// Один проход: файл → правила → остатки WB → разница → предохранитель → отправка → перечитывание.
//
// Итог прохода (status):
//   ok           — всё, что нужно было изменить, изменено и подтверждено перечитыванием (или менять нечего);
//   partial      — часть размеров не подтверждена или отклонена WB;
//   error        — WB недоступен, кончились попытки или WB отказал в доступе; есть список неотправленного;
//   blocked      — сработал предохранитель, проход ждёт подтверждения;
//   stale        — файл устарел, остатки на WB не тронуты;
//   file_missing — файла нет, остатки на WB не тронуты;
//   file_busy    — файл сейчас меняется, проход пропущен;
//   file_changed — файл сменился, устарел или пропал, пока шёл проход: проход прерван до записи;
//   file_clock   — время изменения файла в будущем (сбитые часы), остатки на WB не тронуты;
//   file_error   — файл не того формата, остатки на WB не тронуты;
//   dry_run      — сухой прогон: показано, что ушло бы.
//
// «Обновлено» считаем только по перечитанному: 204 от WB значит лишь «принято».
// Неподтверждённое не запоминаем: разница с WB останется, и следующий проход отправит её снова.
import { parseStocksCsv } from './csv.js';
import { checkGuard } from './guard.js';
import { countReserved, createOrdersReader } from './orders.js';
import { buildPlan } from './plan.js';
import { buildDesired } from './rules.js';
import { readSource } from './source.js';
import { WbError } from './wbClient.js';

const plural = (n, one, few, many) => {
  const d = n % 10;
  const h = n % 100;
  if (d === 1 && h !== 11) return one;
  if (d >= 2 && d <= 4 && (h < 12 || h > 14)) return few;
  return many;
};

/**
 * @param {object} deps
 * @param {ReturnType<import('./config.js').buildConfig>} deps.config
 * @param {ReturnType<import('./wbClient.js').createWbClient>} deps.client
 * @param {ReturnType<import('./logger.js').createLogger>} deps.logger
 * @param {ReturnType<import('./logger.js').createLogger>} deps.changeLog  журнал изменений, отдельный файл
 * @param {ReturnType<import('./state.js').createState>} deps.state
 */
export function createSync({ config, client, logger, changeLog, state, now = Date.now, sleep, sourceFs, orders: ordersReader = createOrdersReader({ client }) }) {
  let sizesCache = null;
  let otherCache = null;
  let passSeq = 0;

  /**
   * Другие склады продавца: размеры, у которых в файле ноль, а там есть остаток.
   * Такой товар продолжает продаваться, хотя на нашем складе его нет. Только чтение: в другие склады сервис не пишет.
   *
   * Остатки других складов читаются по расписанию (раз в otherWarehousesTtlMs) и целиком, а предупреждение
   * считается из них на каждом проходе: смена файла лишних запросов не вызывает.
   * Это вспомогательная проверка: никакая её ошибка основной проход не останавливает.
   */
  async function checkOtherWarehouses(desired, sizes) {
    if (config.otherWarehousesTtlMs === 0) return null;
    if (!otherCache || now() - otherCache.at >= config.otherWarehousesTtlMs) {
      const fresh = { at: now(), checkedAt: new Date(now()).toISOString(), warehouses: [], error: null };
      try {
        const ids = sizes.map((s) => s.chrtId);
        for (const warehouse of await client.getWarehouses()) {
          if (warehouse?.id === config.warehouseId) continue;
          fresh.warehouses.push({ id: warehouse.id, name: String(warehouse.name ?? warehouse.id), stocks: await client.getStocks(warehouse.id, ids) });
        }
      } catch (err) {
        fresh.error = err instanceof WbError ? err.message : `не удалось проверить другие склады: ${err?.message ?? err}`;
        logger.warn('other_warehouses.failed', { message: fresh.error });
      }
      otherCache = fresh;
    }

    const data = { checkedAt: otherCache.checkedAt, warehouses: otherCache.warehouses.map((w) => ({ id: w.id, name: w.name })), items: [], units: 0, error: otherCache.error };
    for (const warehouse of otherCache.warehouses) {
      for (const want of desired.values()) {
        if (want.amount !== 0) continue;
        const amount = warehouse.stocks.get(want.chrtId) ?? 0;
        if (amount <= 0) continue;
        data.items.push({ warehouseId: warehouse.id, warehouseName: warehouse.name, chrtId: want.chrtId, vendorCode: want.size.vendorCode, techSize: want.size.techSize, amount });
        data.units += amount;
      }
    }
    return data;
  }

  /** Таблица «баркод → размер» из карточек. Держим в памяти не дольше cardsTtlMs. */
  async function getSizes() {
    if (sizesCache && now() - sizesCache.at < config.cardsTtlMs) return sizesCache.sizes;
    const sizes = await client.listSizes();
    sizesCache = { sizes, at: now() };
    return sizes;
  }

  /**
   * @param {object} [opts]
   * @param {'apply'|'dry-run'} [opts.mode]
   * @param {string|null} [opts.confirmCode]  код файла, которым подтверждён проход
   */
  async function runPass({ mode = 'apply', confirmCode = null } = {}) {
    const startedMs = now();
    const result = {
      id: ++passSeq,
      mode,
      startedAt: new Date(startedMs).toISOString(),
      finishedAt: null,
      durationMs: 0,
      status: 'error',
      message: '',
      staleMode: null,
      file: null,
      counts: { sizesTotal: 0, desired: 0, unchanged: 0, toChange: 0, zeroed: 0, confirmed: 0, notConfirmed: 0, rejected: 0, unsent: 0 },
      changes: [],
      report: { issues: [], unknownBarcodes: [], sizesNotInFile: [], skippedSizes: [], summedSizes: 0, ambiguousBarcodes: [], notRaised: [], deducted: [] },
      orders: null,
      guard: null,
      otherWarehouses: null,
      error: null,
    };

    const finish = (status, message) => {
      result.status = status;
      result.message = message;
      result.finishedAt = new Date(now()).toISOString();
      result.durationMs = now() - startedMs;
      const brief = {
        id: result.id,
        mode,
        status,
        message,
        startedAt: result.startedAt,
        finishedAt: result.finishedAt,
        durationMs: result.durationMs,
        file: result.file,
        counts: result.counts,
        guard: result.guard,
        error: result.error,
      };
      logger[status === 'ok' || status === 'dry_run' ? 'info' : 'warn']('pass.done', brief);
      if (mode === 'apply') state.update((s) => void (s.lastPass = brief));
      return result;
    };

    try {
      logger.info('pass.start', { id: result.id, mode, file: config.stocksFile, warehouseId: config.warehouseId });

      // 1. Файл
      const source = await readSource({
        file: config.stocksFile,
        staleAfterMs: config.staleAfterMs,
        settleMs: config.fileSettleMs,
        now,
        sleep,
        fs: sourceFs,
      });
      if (source.status === 'busy') return finish('file_busy', `${source.reason}: проход пропущен, остатки на WB не тронуты`);
      if (source.status === 'future') {
        return finish(
          'file_clock',
          `время изменения файла выгрузки на ${Math.round(source.aheadMs / 60000)} мин в будущем: часы складского компьютера или сервера сбиты. Остатки на WB не тронуты`,
        );
      }
      if (source.status !== 'missing') {
        result.file = {
          path: config.stocksFile,
          size: source.size,
          modifiedAt: new Date(source.mtimeMs).toISOString(),
          ageMin: Math.floor(source.ageMs / 60000),
          code: source.code,
          rows: null,
          encoding: null,
        };
      }

      const staleMin = Math.round(config.staleAfterMs / 60000);
      const noFreshFile = source.status === 'missing' || source.status === 'stale';
      const why = source.status === 'missing' ? 'файла выгрузки нет' : `файл выгрузки не обновлялся ${result.file?.ageMin} мин (порог ${staleMin} мин)`;
      if (noFreshFile && config.staleAction !== 'set1') {
        return finish(source.status === 'missing' ? 'file_missing' : 'stale', `${why}: остатки на WB не тронуты`);
      }

      // 2. Что должно стоять на WB
      let parsed = null;
      let sizes;
      let desired;
      if (noFreshFile) {
        // Режим из исходной постановки (STALE_ACTION=set1), выключен по умолчанию: всем размерам остаток 1.
        result.staleMode = 'set1';
        sizes = await getSizes();
        desired = new Map(sizes.map((size) => [size.chrtId, { chrtId: size.chrtId, amount: 1, parts: [], size }]));
      } else {
        parsed = parseStocksCsv(source.buffer, {
          barcodeHeaders: config.csvBarcodeHeaders,
          amountHeaders: config.csvAmountHeaders,
          warehouseHeaders: config.csvWarehouseHeaders,
          warehouseName: config.csvWarehouseName,
        });
        result.file.rows = parsed.rowCount;
        // Выгрузка по нескольким складам: строки других складов не берём, только считаем
        result.file.warehouse = parsed.warehouse;
        result.file.otherWarehouseRows = parsed.otherWarehouses;
        result.file.encoding = parsed.encoding;
        result.report.issues = parsed.issues;
        if (parsed.fileError) return finish('file_error', `файл не разобран: ${parsed.fileError}; остатки на WB не тронуты`);
        sizes = await getSizes();
        const built = buildDesired(parsed, sizes);
        desired = built.desired;
        result.report.unknownBarcodes = built.unknownBarcodes;
        result.report.summedSizes = built.summedSizes.length;
        result.report.ambiguousBarcodes = built.ambiguousBarcodes.map((b) => b.barcode);
        result.report.sizesNotInFile = built.sizesNotInFile;
        result.report.skippedSizes = built.skippedSizes;
        result.counts.sizesTotal = sizes.length;
        // Файл не пустой, а взять из него нечего (все строки с замечаниями или не от этих карточек):
        // это не «изменений нет», а негодный файл. Предохранитель здесь не поможет — подтверждать нечего.
        if (parsed.rowCount > 0 && desired.size === 0) {
          return finish(
            'file_error',
            `из файла не получено ни одного остатка: строк в файле ${parsed.rowCount}, замечаний ${parsed.issues.length}, баркодов без карточек ${built.unknownBarcodes.length}; остатки на WB не тронуты`,
          );
        }

        // Сборочные задания, созданные после выгрузки: в файле их товар ещё числится, а продан уже.
        // На WB должно стоять «файл минус такие задания». Не смогли прочитать задания — не пишем совсем:
        // записать остаток без вычета значит продать то, чего нет.
        if (config.ordersDeduct) {
          const sinceMs = source.mtimeMs - config.ordersExportLagMs;
          result.orders = { enabled: true, since: new Date(sinceMs).toISOString(), counted: 0, sizes: 0, cancelled: 0, unmatched: 0, notInFile: 0 };
          let reserved;
          try {
            reserved = countReserved(await ordersReader.since(sinceMs), { warehouseId: config.warehouseId, sizes });
          } catch (err) {
            if (!(err instanceof WbError)) throw err;
            result.error = { kind: err.kind, status: err.status ?? null, message: err.message };
            return finish('error', `не удалось прочитать сборочные задания: ${err.message}. Без вычета заданий остатки не пишем: остатки на WB не тронуты`);
          }
          Object.assign(result.orders, { counted: reserved.counted, sizes: reserved.byChrt.size, cancelled: reserved.cancelled, unmatched: reserved.unmatched.length });
          if (reserved.unmatched.length > 0) logger.warn('orders.unmatched', { warehouseId: config.warehouseId, orders: reserved.unmatched.slice(0, 50) });
          for (const [chrtId, count] of reserved.byChrt) {
            const want = desired.get(chrtId);
            if (!want) {
              result.orders.notInFile++; // размера нет в файле или его строка некорректна: остаток и так не трогаем
              continue;
            }
            desired.set(chrtId, { ...want, amount: Math.max(0, want.amount - count), fileAmount: want.amount, reserved: count });
          }
        } else {
          result.orders = { enabled: false };
        }
      }

      // 3. Что стоит на WB сейчас. Размера нет в ответе — значит ноль.
      const current = await client.getStocks(config.warehouseId, sizes.map((s) => s.chrtId));
      const wbAmount = (chrtId) => current.get(chrtId) ?? 0;
      result.report.sizesNotInFile = result.report.sizesNotInFile.map((s) => ({
        chrtId: s.chrtId,
        vendorCode: s.vendorCode,
        techSize: s.techSize,
        wbAmount: wbAmount(s.chrtId),
      }));
      result.report.skippedSizes = result.report.skippedSizes.map((s) => ({
        chrtId: s.size.chrtId,
        vendorCode: s.size.vendorCode,
        techSize: s.size.techSize,
        reason: s.reason,
        wbAmount: wbAmount(s.size.chrtId),
      }));

      // Размеры с заданиями после выгрузки: в файле X, заданий Y, на WB должно быть Z
      result.report.deducted = [...desired.values()]
        .filter((want) => want.reserved > 0)
        .map((want) => ({
          chrtId: want.chrtId,
          vendorCode: want.size.vendorCode,
          techSize: want.size.techSize,
          fileAmount: want.fileAmount,
          reserved: want.reserved,
          target: want.amount,
          wbAmount: wbAmount(want.chrtId),
        }));
      const fileOf = (chrtId, fallback) => desired.get(chrtId)?.fileAmount ?? fallback;
      const reservedOf = (chrtId) => desired.get(chrtId)?.reserved ?? 0;

      // 4. Разница
      const plan = buildPlan({ desired, current, sizes, parsed });

      // Тот же файл остаток обратно не поднимает. Если размер уже стоял на WB по этому файлу, а теперь на WB
      // меньше, значит, его продали после выгрузки: в файле этих продаж быть не может. Поднять — продать то,
      // чего нет. Ждём следующую выгрузку. Уменьшения и размеры, которые по этому файлу ещё не доехали, идут как обычно.
      const settledBefore = state.load().settled;
      const settled = new Set(!result.staleMode && settledBefore?.code === source.code ? settledBefore.ids : []);
      const held = plan.changes.filter((c) => c.to > c.from && settled.has(c.chrtId));
      if (held.length > 0) {
        const heldIds = new Set(held.map((c) => c.chrtId));
        plan.changes = plan.changes.filter((c) => !heldIds.has(c.chrtId));
      }
      result.report.notRaised = held.map((c) => ({
        chrtId: c.chrtId,
        vendorCode: c.vendorCode,
        techSize: c.techSize,
        wbAmount: c.from,
        fileAmount: fileOf(c.chrtId, c.to),
        reserved: reservedOf(c.chrtId),
        target: c.to,
      }));
      const heldNote = held.length > 0 ? `; у ${held.length} ${plural(held.length, 'размера', 'размеров', 'размеров')} на WB меньше, чем в файле: файл тот же, обратно не поднимаем` : '';
      /** Запоминаем размеры, которые по этому файлу уже стоят на WB как в файле. */
      const markSettled = (confirmedIds) => {
        if (result.staleMode) return;
        state.update((s) => {
          const ids = new Set(s.settled?.code === source.code ? s.settled.ids : []);
          for (const [chrtId, want] of desired) if (wbAmount(chrtId) === want.amount) ids.add(chrtId);
          for (const id of confirmedIds) ids.add(id);
          s.settled = { code: source.code, ids: [...ids] };
        });
      };

      Object.assign(result.counts, {
        sizesTotal: sizes.length,
        desired: desired.size,
        unchanged: plan.unchanged,
        toChange: plan.changes.length,
        zeroed: plan.stats.zeroed,
      });
      result.changes = plan.changes.map((c) => ({ ...c, fileAmount: fileOf(c.chrtId, c.to), reserved: reservedOf(c.chrtId), result: 'planned', actual: null, reason: null }));

      // Предупреждение для страницы: ноль в файле, а на другом складе продавца остаток есть.
      if (!result.staleMode) result.otherWarehouses = await checkOtherWarehouses(desired, sizes);

      // 5. Предохранитель. В режиме set1 не применяется: это осознанный выбор настройки.
      let guardConfirmed = false;
      if (!result.staleMode) {
        const saved = state.load();
        const guard = checkGuard({
          stats: plan.stats,
          rowCount: parsed.rowCount,
          counts: {
            desired: desired.size,
            sizes: sizes.length,
            unknownBarcodes: result.report.unknownBarcodes.length,
            fileBarcodes: parsed.barcodes.size + parsed.skipped.size,
          },
          lastApplied: saved.lastApplied,
          limits: {
            maxZeroedShare: config.guardMaxZeroedShare,
            zeroedMinCount: config.guardZeroedMinCount,
            minRowsShare: config.guardMinRowsShare,
            maxUnknownShare: config.guardMaxUnknownShare,
          },
          code: source.code,
          confirmCode: confirmCode ?? saved.confirmed?.code ?? null,
        });
        if (guard.triggered) result.guard = guard;
        guardConfirmed = guard.confirmed;
        if (guard.blocked) {
          // Подозрение на неполный ответ WB: таблицу размеров из памяти выбрасываем,
          // следующий проход прочитает карточки заново и, если WB ответит полностью, пойдёт сам.
          if (guard.wbSuspect) sizesCache = null;
          if (mode === 'apply') {
            state.update((s) => void (s.pending = { code: guard.code, reasons: guard.reasons, at: new Date(now()).toISOString(), file: config.stocksFile }));
          }
          return finish('blocked', `сработал предохранитель: ${guard.reasons.join('; ')}. Остатки на WB не тронуты, нужен код подтверждения ${guard.code}`);
        }
      }

      const n = plan.changes.length;
      if (mode === 'dry-run') {
        return finish('dry_run', `сухой прогон: изменил бы ${n} ${plural(n, 'размер', 'размера', 'размеров')}, на WB ничего не отправлено${heldNote}`);
      }

      // Точка отсчёта для предохранителя на следующих проходах.
      const markApplied = () =>
        state.update((s) => {
          if (!result.staleMode) {
            const prev = s.lastApplied ?? {};
            // Для файла — наибольшее из применённого: файл, который понемногу короче, не должен сдвигать порог.
            // Опустить точку отсчёта может только подтверждение человека.
            const base = (before, value) => (guardConfirmed ? value : Math.max(Number(before) || 0, value));
            // Сколько размеров должно остаться на WB с остатком после этого прохода.
            let withStock = 0;
            for (const size of sizes) {
              const amount = desired.has(size.chrtId) ? desired.get(size.chrtId).amount : wbAmount(size.chrtId);
              if (amount > 0) withStock++;
            }
            s.lastApplied = {
              code: source.code,
              rowCount: base(prev.rowCount, parsed.rowCount),
              desiredCount: base(prev.desiredCount, desired.size),
              sizesCount: sizes.length,
              withStock,
              at: new Date(now()).toISOString(),
            };
          }
          s.pending = null;
          s.confirmed = null;
        });

      if (n === 0) {
        markApplied();
        markSettled([]);
        const same = result.report.deducted.length > 0 ? 'изменений нет: остатки на WB уже равны файлу за вычетом заданий после выгрузки' : 'изменений нет: остатки на WB уже совпадают с файлом';
        return finish('ok', held.length > 0 ? `отправлять нечего${heldNote}` : same);
      }

      // Перед записью убеждаемся, что файл всё тот же и не устарел. Чтение WB могло затянуться (повторы,
      // паузы), а писать остатки из файла, которого уже нет или который заменён, нельзя.
      if (!result.staleMode) {
        const again = await readSource({ file: config.stocksFile, staleAfterMs: config.staleAfterMs, settleMs: config.fileSettleMs, now, sleep, fs: sourceFs });
        if (again.status !== 'ok' || again.code !== source.code) {
          const what = { missing: 'пропал', stale: 'устарел', future: 'получил время из будущего', busy: 'занят или меняется' }[again.status] ?? 'изменился';
          return finish('file_changed', `файл выгрузки ${what}, пока шёл проход: проход прерван до записи, остатки на WB не тронуты. Следующий проход возьмёт текущий файл`);
        }
      }

      // 6. Отправка разницы
      const sent = await client.sendStocks(config.warehouseId, plan.changes.map((c) => ({ chrtId: c.chrtId, amount: c.to })));

      // 7. Перечитываем отправленные размеры: только это считается подтверждением
      // «Нет в ответе — ноль» верно только для правдоподобного ответа. Поэтому вместе с отправленными
      // размерами перечитываем несколько свидетелей — размеров, у которых остаток точно есть и не менялся.
      // Если WB не вернул даже их, его ответу про «отсутствующие» размеры верить нельзя.
      const changedIds = new Set(plan.changes.map((c) => c.chrtId));
      let witnesses = sizes.filter((s) => !changedIds.has(s.chrtId) && wbAmount(s.chrtId) > 0).slice(0, 3).map((s) => s.chrtId);
      if (witnesses.length === 0) witnesses = plan.changes.filter((c) => c.to > 0).slice(0, 3).map((c) => c.chrtId);
      let after = null;
      let verifyError = null;
      try {
        after = await client.getStocks(config.warehouseId, [...changedIds, ...witnesses.filter((id) => !changedIds.has(id))]);
      } catch (err) {
        if (!(err instanceof WbError)) throw err;
        verifyError = err;
      }
      const answerTrusted = after !== null && witnesses.every((id) => after.has(id));

      const rejected = new Map(sent.rejected.map((r) => [r.chrtId, r]));
      const unsent = new Set(sent.unsent.map((u) => u.chrtId));
      for (const change of result.changes) {
        const absent = after !== null && !after.has(change.chrtId);
        const actual = after === null || (absent && !answerTrusted) ? null : (after.get(change.chrtId) ?? 0); // нет в правдоподобном ответе — ноль
        change.actual = actual;
        if (rejected.has(change.chrtId)) {
          change.result = 'rejected';
          change.reason = `WB отклонил: ${rejected.get(change.chrtId).code} ${rejected.get(change.chrtId).message}`.trim();
          result.counts.rejected++;
        } else if (after && actual === change.to) {
          change.result = 'confirmed';
          result.counts.confirmed++;
        } else if (unsent.has(change.chrtId)) {
          change.result = 'unsent';
          change.reason = 'не отправлено: проход остановлен из-за ошибки';
          result.counts.unsent++;
        } else {
          change.result = 'not_confirmed';
          if (after === null) change.reason = 'WB принял запрос, но перечитать остатки не удалось';
          else if (actual === null) change.reason = 'WB принял запрос, но ответу на перечитывание верить нельзя: в ответе WB нет размеров, у которых остаток точно есть';
          else change.reason = `WB принял запрос, но остаток на WB ${actual}, а не ${change.to}`;
          result.counts.notConfirmed++;
        }
        changeLog.info('change', {
          pass: result.id,
          warehouseId: config.warehouseId,
          chrtId: change.chrtId,
          vendorCode: change.vendorCode,
          techSize: change.techSize,
          was: change.from,
          file: change.fileAmount,
          orders: change.reserved,
          set: change.to,
          actual,
          result: change.result,
          lines: change.lines,
        });
      }

      markSettled(result.changes.filter((ch) => ch.result === 'confirmed').map((ch) => ch.chrtId));

      const c = result.counts;
      const tally = `подтверждено ${c.confirmed}, не подтверждено ${c.notConfirmed}, отклонено WB ${c.rejected}, не отправлено ${c.unsent}${heldNote}`;
      if (sent.error) {
        result.error = sent.error;
        return finish('error', `проход остановлен: ${sent.error.message}. Итог: ${tally}. Следующий проход возьмёт свежий файл`);
      }
      markApplied();
      if (verifyError) {
        result.error = { kind: verifyError.kind, status: verifyError.status ?? null, message: verifyError.message };
        return finish('partial', `остатки отправлены, но перечитать их не удалось: ${verifyError.message}. Итог: ${tally}`);
      }
      if (c.notConfirmed + c.rejected + c.unsent > 0) return finish('partial', `применено не всё: ${tally}`);
      return finish('ok', result.staleMode ? `${why}: по настройке STALE_ACTION=set1 всем размерам поставлен остаток 1; ${tally}` : `всё применено и подтверждено: ${tally}`);
    } catch (err) {
      if (!(err instanceof WbError)) throw err;
      result.error = { kind: err.kind, status: err.status ?? null, message: err.message };
      return finish('error', `проход остановлен: ${err.message}. Остатки на WB этим проходом не менялись`);
    }
  }

  return { runPass };
}
