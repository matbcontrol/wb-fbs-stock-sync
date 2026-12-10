// Маркированные сборочные задания (товар с кодом «Честного знака»).
//
// Что делает сервис:
//   - берёт только задания, которым WB требует код маркировки (requiredMeta содержит sgtin), и только
//     на своём складе. Обычные задания и карточки не трогает;
//   - держит одну открытую поставку на все маркированные задания. Её id хранится в состоянии:
//     после перезапуска вторая не создаётся. Поставку сервис не закрывает и в доставку не передаёт;
//   - порядок для одного задания: выбрать код и записать его за заданием в состояние → добавить задание
//     в поставку → приложить код. Если шаг упал, следующий проход продолжает с того же кода;
//   - если кода для задания нет, задание в поставку не добавляется (иначе склад не отгрузит всю поставку)
//     и показывается как «нет кода маркировки». Файл кодов перечитывается каждый проход.
//
// Код подбирается по товару: в коде маркировки после «01» идёт GTIN, он же баркод товара с ведущим нулём.
import { existsSync, readFileSync } from 'node:fs';
import { decodeBuffer } from './csv.js';
import { WbError } from './wbClient.js';

/** Коды из файла: по одному в строке. Разделитель GS (0x1D) внутри кода сохраняется. */
export function parseCodes(text) {
  const seen = new Set();
  const codes = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    const code = raw.replace(/^﻿/, '').trim();
    if (code === '' || seen.has(code)) continue;
    seen.add(code);
    const gtin = /^01(\d{14})/.exec(code)?.[1] ?? null;
    codes.push({ code, gtin, barcode: gtin ? gtin.replace(/^0+/, '') : null });
  }
  return codes;
}

/** Код для показа: начало с GTIN, без служебных символов. */
export const shortCode = (code) => (code ? `${code.replace(/[\u0000-\u001f]/g, '·').slice(0, 20)}…` : null);

const STOP_KINDS = new Set(['fatal', 'exhausted', 'rate_limited']);

/**
 * @param {object} deps
 * @param {ReturnType<import('./config.js').buildConfig>} deps.config
 * @param {ReturnType<import('./wbClient.js').createWbClient>} deps.client
 * @param {ReturnType<import('./state.js').createState>} deps.state
 * @param {ReturnType<import('./logger.js').createLogger>} deps.logger
 */
export function createMarking({ config, client, state, logger, now = Date.now }) {
  const iso = () => new Date(now()).toISOString();

  function readCodes() {
    if (!existsSync(config.codesFile)) return { codes: [], note: `файла кодов ${config.codesFile} нет` };
    return { codes: parseCodes(decodeBuffer(readFileSync(config.codesFile)).text), note: null };
  }

  const json = (reply) => (reply.text ? JSON.parse(reply.text) : null);

  /** Поставка из состояния уже закрыта складом? Не смогли узнать — считаем открытой. */
  async function supplyClosed(supplyId) {
    try {
      return json(await client.request('marketplace', 'GET', `/api/v3/supplies/${encodeURIComponent(supplyId)}`))?.done === true;
    } catch (err) {
      if (!(err instanceof WbError) || STOP_KINDS.has(err.kind)) throw err;
      return false;
    }
  }

  /** @param {{mode?: 'apply'|'dry-run'}} [opts] */
  async function run({ mode = 'apply' } = {}) {
    const result = {
      mode,
      startedAt: iso(),
      supplyId: null,
      orders: [],
      counts: { marked: 0, done: 0, noCode: 0, inProgress: 0, errors: 0 },
      error: null,
      message: '',
    };
    const finish = (message) => {
      const c = result.counts;
      result.message = message ?? `маркированных заданий: ${c.marked}; код приложен: ${c.done}; нет кода маркировки: ${c.noCode}; не доделано: ${c.inProgress}; ошибок: ${c.errors}${result.supplyId ? `; поставка ${result.supplyId}` : ''}`;
      logger[result.error || c.errors ? 'warn' : 'info']('marking.done', { mode, supplyId: result.supplyId, counts: c, message: result.message, orders: result.orders });
      return result;
    };

    try {
      const { codes, note } = readCodes();
      const fresh = json(await client.request('marketplace', 'GET', '/api/v3/orders/new'));
      if (!Array.isArray(fresh?.orders)) throw new WbError('protocol', 'новые сборочные задания: в ответе WB нет списка «orders»');
      const marked = fresh.orders.filter((o) => o?.warehouseId === config.warehouseId && (o.requiredMeta ?? []).includes('sgtin'));

      const saved = state.load();
      const mk = saved.marking && typeof saved.marking === 'object' ? saved.marking : { supplyId: null, orders: {} };
      mk.orders ??= {};
      const persist = () => {
        if (mode === 'apply') state.update((s) => void (s.marking = mk));
      };
      result.supplyId = mk.supplyId ?? null;

      // Задания: те, что уже ведём (в том числе недоделанные с прошлого прохода), и новые маркированные.
      const tasks = new Map();
      for (const [id, rec] of Object.entries(mk.orders)) tasks.set(Number(id), { id: Number(id), rec });
      for (const o of marked) {
        if (!tasks.has(o.id)) tasks.set(o.id, { id: o.id, rec: null, article: o.article, skus: Array.isArray(o.skus) ? o.skus.map(String) : [] });
      }
      result.counts.marked = tasks.size;

      // Шаг 1. Выбираем код и записываем его за заданием ДО любых запросов на запись.
      const used = new Set(Object.values(mk.orders).map((r) => r.code));
      for (const task of tasks.values()) {
        if (task.rec) continue;
        const pick = codes.find((c) => !used.has(c.code) && c.barcode && task.skus.includes(c.barcode));
        if (!pick) continue;
        used.add(pick.code);
        task.rec = { code: pick.code, article: task.article, skus: task.skus, step: 'assigned', assignedAt: iso(), error: null };
        if (mode === 'apply') mk.orders[task.id] = task.rec;
      }
      persist();

      const outcome = (task, status, noteText = null) => {
        result.orders.push({
          id: task.id,
          article: task.rec?.article ?? task.article,
          status,
          code: shortCode(task.rec?.code),
          supplyId: status === 'no_code' || status === 'planned' ? null : (mk.supplyId ?? null),
          note: noteText,
        });
        if (status === 'done') result.counts.done++;
        else if (status === 'no_code') result.counts.noCode++;
        else if (status === 'error') result.counts.errors++;
        else result.counts.inProgress++;
      };

      if (mode === 'dry-run') {
        for (const task of tasks.values()) {
          if (!task.rec) outcome(task, 'no_code', note ?? 'нет кода маркировки для этого товара: в поставку не добавляем');
          else if (task.rec.step === 'done') outcome(task, 'done');
          else outcome(task, 'planned', `сделал бы: ${task.rec.step === 'assigned' ? 'добавить в поставку и ' : ''}приложить код`);
        }
        return finish();
      }

      // Шаг 2. Одна открытая поставка. Создаём, только если её нет в состоянии или её уже закрыл склад.
      const toAdd = [...tasks.values()].filter((t) => t.rec?.step === 'assigned');
      if (toAdd.length > 0 && (!mk.supplyId || (await supplyClosed(mk.supplyId)))) {
        const created = json(await client.request('marketplace', 'POST', '/api/v3/supplies', { name: `Маркированные задания ${iso().slice(0, 10)}` }));
        if (typeof created?.id !== 'string' || created.id === '') throw new WbError('protocol', 'создание поставки: WB не вернул id поставки');
        mk.supplyId = created.id;
        mk.supplyCreatedAt = iso();
        persist(); // id поставки в состоянии раньше, чем в неё что-то добавлено: после сбоя вторую не создадим
        logger.info('marking.supply_created', { supplyId: mk.supplyId });
      }
      result.supplyId = mk.supplyId ?? null;

      // Шаги 3 и 4 по каждому заданию: в поставку, затем код. Сбой одного задания не мешает остальным.
      let stopped = null;
      for (const task of tasks.values()) {
        if (!task.rec) {
          outcome(task, 'no_code', note ?? 'нет кода маркировки для этого товара: в поставку не добавляем');
          continue;
        }
        const rec = task.rec;
        if (rec.step === 'done') {
          outcome(task, 'done');
          continue;
        }
        if (stopped) {
          outcome(task, rec.step, `не доделано: ${stopped}`);
          continue;
        }
        try {
          if (rec.step === 'assigned') {
            const reply = await client.request('marketplace', 'PATCH', `/api/marketplace/v3/supplies/${encodeURIComponent(mk.supplyId)}/orders`, { orders: [task.id] });
            if (reply.status === 409) throw new WbError('conflict', `WB не добавил задание в поставку: ${reply.text.slice(0, 200)}`, { status: 409 });
            rec.step = 'in_supply';
            rec.supplyId = mk.supplyId;
            rec.error = null;
            persist();
          }
          if (rec.step === 'in_supply') {
            const reply = await client.request('marketplace', 'PUT', `/api/v3/orders/${task.id}/meta/sgtin`, { sgtins: [rec.code] });
            if (reply.status === 409) throw new WbError('conflict', `WB не принял код маркировки: ${reply.text.slice(0, 200)}`, { status: 409 });
            // 204 значит «принято»: подтверждением считаем только код, прочитанный обратно из задания.
            const meta = json(await client.request('marketplace', 'POST', '/api/marketplace/v3/orders/meta', { orders: [task.id] }));
            const entry = (meta?.orders ?? []).find((o) => o?.id === task.id);
            const sgtin = (entry?.metaDetails ?? []).find((d) => d?.key === 'sgtin');
            // Сравниваем по началу кода до разделителя GS (GTIN и серийный номер): хвост WB может вернуть в другом виде.
            if (!JSON.stringify(sgtin?.value ?? null).includes(rec.code.split('\u001d')[0])) {
              throw new WbError('conflict', 'WB принял код, но в задании он не появился: повторим на следующем проходе', { status: 204 });
            }
            rec.step = 'done';
            rec.doneAt = iso();
            rec.error = null;
            persist();
          }
          outcome(task, 'done');
        } catch (err) {
          if (!(err instanceof WbError)) throw err;
          rec.error = err.message;
          persist(); // код остаётся за заданием: следующий проход продолжит с него
          outcome(task, 'error', `шаг «${rec.step === 'assigned' ? 'добавить в поставку' : 'приложить код'}»: ${err.message}`);
          if (STOP_KINDS.has(err.kind)) stopped = err.message;
        }
      }
      return finish();
    } catch (err) {
      if (!(err instanceof WbError)) throw err;
      result.error = { kind: err.kind, status: err.status ?? null, message: err.message };
      return finish(`маркированные задания не обработаны: ${err.message}`);
    }
  }

  return { run };
}
