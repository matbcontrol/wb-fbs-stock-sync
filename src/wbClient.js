// Клиент WB API: очередь с ограничением скорости, повторы, таймаут, лог каждого запроса и ответа.
//
// Что повторяем и что нет:
//   - 429                — ждём, сколько сказал WB (X-Ratelimit-Retry), пауза общая для всех запросов к адресу;
//   - 429 с паузой больше maxPauseMs — ошибка 'rate_limited': внутри прохода столько не спим,
//                          а пока срок не вышел, запросы к этому адресу не отправляются;
//   - 5XX, сеть, таймаут — повтор с нарастающей паузой;
//   - предел попыток     — ошибка 'exhausted': проход заканчивается, следующий берёт свежий файл;
//   - 401, 402, 403, 406 — ошибка 'fatal': повторять бессмысленно, проход останавливается;
//   - прочие 4XX         — ошибка 'bad_request': запрос неверный, повтор его не исправит;
//   - 409 при записи остатков — WB не принял конкретные товары: они уходят в отчёт, остальные досылаем.
//
// Повтор PUT безопасен: остаток передаётся значением, а не приращением,
// поэтому дважды применённый запрос даёт тот же результат, что и один.
import { MAX_AMOUNT } from './csv.js';
import { MASK, errorInfo, maskSecrets } from './logger.js';
import { RateLimiter } from './rateLimiter.js';

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FATAL_STATUSES = new Map([
  [401, 'WB не принял токен (401)'],
  [402, 'WB требует оплату доступа к API (402)'],
  [403, 'у токена нет доступа к этому методу (403)'],
  [406, 'WB заблокировал обновление остатков (406)'],
]);

const CARDS_PATH = '/content/v2/get/cards/list';
const MAX_409_ROUNDS = 5;

export class WbError extends Error {
  /**
   * @param {'fatal'|'bad_request'|'exhausted'|'conflict'|'protocol'} kind
   * @param {string} message
   * @param {object} [extra]  status, body, attempts, last
   */
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'WbError';
    this.kind = kind;
    Object.assign(this, extra);
  }
}

/** Пауза перед повтором: base, 2·base, 4·base… не больше max, плюс до 20% случайной добавки. */
export function backoffDelay(attempt, baseMs, maxMs, random = Math.random) {
  const pure = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.min(maxMs, Math.round(pure * (1 + 0.2 * random())));
}

const chunk = (list, size) => {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
};

const short = (text) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

/**
 * @param {object} opts
 * @param {string} opts.token
 * @param {string} opts.contentUrl
 * @param {string} opts.marketplaceUrl
 * @param {number} [opts.timeoutMs]                      таймаут одного запроса
 * @param {{attempts?: number, baseMs?: number, maxMs?: number}} [opts.retry]
 * @param {{marketplaceMs?: number, contentMs?: number}} [opts.intervals]  минимальный промежуток между запросами
 * @param {number} [opts.maxPauseMs]                     дольше этого по требованию WB (429) внутри прохода не ждём
 * @param {number} [opts.batchSize]                      размеров в одном запросе остатков, не больше 1000
 * @param {number} [opts.cardsPageSize]
 * @param {number} [opts.ordersPageSize]                 заданий на странице общего списка, не больше 1000
 * @param {ReturnType<import('./logger.js').createLogger>} opts.logger
 */
export function createWbClient({
  token,
  contentUrl,
  marketplaceUrl,
  timeoutMs = 15000,
  retry = {},
  intervals = {},
  maxPauseMs = 60_000,
  batchSize = 1000,
  cardsPageSize = 100,
  ordersPageSize = 1000,
  logger,
  fetchImpl = globalThis.fetch,
  sleep = realSleep,
  now = Date.now,
  random = Math.random,
}) {
  const attempts = retry.attempts ?? 5;
  const baseMs = retry.baseMs ?? 1000;
  const maxMs = retry.maxMs ?? 30000;

  const hosts = {
    marketplace: { url: marketplaceUrl, limiter: new RateLimiter({ intervalMs: intervals.marketplaceMs ?? 1100, now, sleep }) },
    content: { url: contentUrl, limiter: new RateLimiter({ intervalMs: intervals.contentMs ?? 700, now, sleep }) },
  };
  let seq = 0;

  /**
   * Один запрос к WB с очередью, повторами и логом.
   * Возвращает ответы 2XX и 409 (его разбирает вызывающий); на остальное бросает WbError.
   * @param {'marketplace'|'content'} hostKey
   */
  async function request(hostKey, method, path, body) {
    const host = hosts[hostKey];
    const url = host.url + path;
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { Authorization: token, Accept: 'application/json' };
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    const id = ++seq;
    let last = null;

    for (let attempt = 1; attempt <= attempts; attempt++) {
      // WB недавно просил долго не обращаться: не засыпаем на этот срок и не шлём запрос, а сразу говорим об этом.
      const stillPausedMs = host.limiter.pausedUntil - now();
      if (stillPausedMs > maxPauseMs) {
        throw new WbError('rate_limited', `${method} ${path}: WB просил не обращаться ещё ${Math.ceil(stillPausedMs / 1000)} с (429), запрос не отправлен`, {
          status: 429,
          retryAfterMs: stillPausedMs,
        });
      }
      const release = await host.limiter.acquire();
      const started = now();
      let res;
      let text;
      let failure = null;
      // Очередь освобождаем в finally сразу после acquire: что бы ни случилось между «взяли очередь»
      // и «запрос завершён» (ответ, ошибка сети, сбой записи в лог), следующий запрос не зависнет.
      try {
        // Заголовки пишем все, но значение токена — никогда (логгер дополнительно вычищает его по значению).
        logger.info('wb.request', { id, attempt, method, url, headers: { ...headers, Authorization: MASK }, body: payload ?? null });
        try {
          res = await fetchImpl(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
          // Если WB или прокси по дороге вернули наш токен в теле ответа, дальше он не идёт:
          // ни в текст ошибки, ни в сводку, ни на страницу.
          text = maskSecrets(await res.text(), [token]);
        } catch (err) {
          failure = err;
        }
      } finally {
        release();
      }

      if (failure) {
        const err = failure;
        const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        last = {
          kind: timedOut ? 'timeout' : 'network',
          message: timedOut ? `WB не ответил за ${timeoutMs} мс` : `сетевая ошибка: ${err?.cause?.code ?? err?.message ?? err}`,
        };
        const pauseMs = attempt < attempts ? backoffDelay(attempt, baseMs, maxMs, random) : 0;
        logger.warn('wb.error', { id, attempt, method, url, ms: now() - started, problem: last.kind, error: errorInfo(err), retryInMs: pauseMs });
        if (pauseMs > 0) await sleep(pauseMs);
        continue;
      }

      const status = res.status;
      const resHeaders = Object.fromEntries(res.headers);
      logger.info('wb.response', { id, attempt, method, url, status, ms: now() - started, headers: resHeaders, body: text });
      const reply = { status, headers: resHeaders, text };

      if (status >= 200 && status < 300) return reply;

      if (status === 429) {
        const sec = Number(res.headers.get('x-ratelimit-retry'));
        const pauseMs = Number.isFinite(sec) && sec > 0 ? Math.ceil(sec * 1000) : backoffDelay(attempt, baseMs, maxMs, random);
        host.limiter.pauseFor(pauseMs); // общая пауза: её ждут все запросы к этому адресу
        last = { kind: 'rate_limit', status, message: 'WB ответил 429 (слишком много запросов)' };
        if (pauseMs > maxPauseMs) {
          // WB просит ждать дольше, чем разумно спать внутри прохода: за это время файл устареет,
          // а проход записал бы давно прочитанные остатки. Заканчиваем проход ошибкой; паузу помним.
          logger.warn('wb.retry', { id, attempt, reason: '429', pauseMs, shared: true, givenUp: true });
          throw new WbError(
            'rate_limited',
            `${method} ${path}: WB просит не обращаться ещё ${Math.ceil(pauseMs / 1000)} с (429); это больше предела ${Math.round(maxPauseMs / 1000)} с, проход остановлен`,
            { status, retryAfterMs: pauseMs },
          );
        }
        logger.warn('wb.retry', { id, attempt, reason: '429', pauseMs, shared: true });
        continue;
      }
      if (status >= 500 || status === 408) {
        last = { kind: 'server', status, message: `WB ответил ${status}` };
        if (attempt < attempts) {
          const pauseMs = backoffDelay(attempt, baseMs, maxMs, random);
          logger.warn('wb.retry', { id, attempt, reason: String(status), pauseMs, shared: false });
          await sleep(pauseMs);
        }
        continue;
      }
      if (status === 409) return reply;
      if (FATAL_STATUSES.has(status)) {
        throw new WbError('fatal', `${FATAL_STATUSES.get(status)}: ${short(text)}`, { status, body: text });
      }
      throw new WbError('bad_request', `WB отклонил запрос ${method} ${path} (${status}): ${short(text)}`, { status, body: text });
    }

    throw new WbError('exhausted', `${method} ${path}: не получилось за ${attempts} попыток, последняя причина: ${last.message}`, {
      attempts,
      last,
      status: last.status,
    });
  }

  function parseJson(reply, what) {
    try {
      return JSON.parse(reply.text);
    } catch {
      throw new WbError('protocol', `${what}: в ответе WB не JSON: ${short(reply.text)}`, { status: reply.status, body: reply.text });
    }
  }

  /**
   * Ответ WB должен быть той формы, которую мы ждём. Ответ 200 с другим содержимым — это не «пусто»,
   * а сбой: по нему нельзя решать, что на WB нет карточек или остатков.
   */
  function expectList(reply, what, key = null) {
    const json = parseJson(reply, what);
    const list = key === null ? json : json?.[key];
    if (!Array.isArray(list)) {
      const where = key === null ? 'ждали список' : `нет списка «${key}»`;
      throw new WbError('protocol', `${what}: WB ответил ${reply.status}, но ${where}: ${short(reply.text)}`, { status: reply.status, body: reply.text });
    }
    return { json, list };
  }

  /** Склады продавца. */
  async function getWarehouses() {
    return expectList(await request('marketplace', 'GET', '/api/v3/warehouses'), 'список складов').list;
  }

  /**
   * Все размеры из карточек: таблица «баркод → размер».
   * @returns {Promise<import('./rules.js').Size[]>}
   */
  async function listSizes() {
    const byChrt = new Map();
    let cursor = { limit: cardsPageSize };
    for (let page = 1; ; page++) {
      const reply = await request('content', 'POST', CARDS_PATH, {
        settings: { sort: { ascending: true }, cursor, filter: { withPhoto: -1 } },
      });
      if (reply.status !== 200) throw new WbError('protocol', `список карточек: неожиданный ответ ${reply.status}`, reply);
      const { json, list: cards } = expectList(reply, 'список карточек', 'cards');
      for (const card of cards) {
        for (const size of card?.sizes ?? []) {
          if (!Number.isInteger(size?.chrtID)) continue;
          byChrt.set(size.chrtID, {
            chrtId: size.chrtID,
            nmId: card.nmID,
            vendorCode: card.vendorCode ?? '',
            techSize: size.techSize ?? '',
            skus: size.skus ?? [],
          });
        }
      }
      const next = json.cursor;
      if (!next || !(next.total >= cardsPageSize)) break;
      if (next.updatedAt === cursor.updatedAt && next.nmID === cursor.nmID) {
        throw new WbError('protocol', 'список карточек: курсор не двигается, останавливаюсь');
      }
      cursor = { limit: cardsPageSize, updatedAt: next.updatedAt, nmID: next.nmID };
    }
    // Без таблицы «баркод → размер» проход превратился бы в «изменений нет» при любом файле.
    if (byChrt.size === 0) throw new WbError('protocol', 'список карточек: WB вернул пустой список карточек, таблицу «баркод → размер» построить не из чего');
    return [...byChrt.values()];
  }

  /**
   * Текущие остатки на складе. Размеров без записи об остатке в ответе нет.
   * @returns {Promise<Map<number, number>>} chrtId → остаток
   */
  async function getStocks(warehouseId, chrtIds) {
    const stocks = new Map();
    for (const part of chunk(chrtIds, batchSize)) {
      const reply = await request('marketplace', 'POST', `/api/v3/stocks/${warehouseId}`, { chrtIds: part });
      if (reply.status !== 200) throw new WbError('protocol', `чтение остатков: неожиданный ответ ${reply.status}`, reply);
      // WB отдаёт по строке на баркод: у размера с двумя баркодами две одинаковые строки.
      for (const row of expectList(reply, 'чтение остатков', 'stocks').list) {
        if (Number.isInteger(row?.chrtId) && Number.isInteger(row?.amount)) stocks.set(row.chrtId, row.amount);
      }
    }
    return stocks;
  }

  /**
   * Сборочные задания: общий список постранично и отдельно новые. Статуса в этих ответах нет.
   * @param {{dateFrom?: number|null}} [opts]  Unix-время в секундах: задания, созданные не раньше него
   * @returns {Promise<object[]>} задания без повторов
   */
  async function listOrders({ dateFrom = null } = {}) {
    const byId = new Map();
    let next = 0;
    for (let page = 1; ; page++) {
      const query = `limit=${ordersPageSize}&next=${next}${dateFrom ? `&dateFrom=${dateFrom}` : ''}`;
      const reply = await request('marketplace', 'GET', `/api/v3/orders?${query}`);
      if (reply.status !== 200) throw new WbError('protocol', `список сборочных заданий: неожиданный ответ ${reply.status}`, reply);
      const { json, list } = expectList(reply, 'список сборочных заданий', 'orders');
      for (const order of list) if (Number.isInteger(order?.id)) byId.set(order.id, order);
      // Неполная страница — последняя. API на стенде и на последней странице отдаёт next (id последнего задания).
      if (list.length < ordersPageSize) break;
      const cursor = json.next;
      if (!Number.isInteger(cursor) || cursor === 0) break;
      if (cursor === next || page >= 1000) throw new WbError('protocol', 'список сборочных заданий: курсор не двигается, останавливаюсь');
      next = cursor;
    }
    // Новые задания читаем и отдельным методом: вдруг общий список отдаёт их с задержкой.
    const reply = await request('marketplace', 'GET', '/api/v3/orders/new');
    if (reply.status !== 200) throw new WbError('protocol', `новые сборочные задания: неожиданный ответ ${reply.status}`, reply);
    for (const order of expectList(reply, 'новые сборочные задания', 'orders').list) {
      if (Number.isInteger(order?.id) && !byId.has(order.id)) byId.set(order.id, order);
    }
    return [...byId.values()];
  }

  /**
   * Статусы сборочных заданий.
   * @param {number[]} ids
   * @returns {Promise<Map<number, {supplierStatus: string|null, wbStatus: string|null}>>}
   */
  async function getOrderStatuses(ids) {
    const statuses = new Map();
    for (const part of chunk(ids, 1000)) {
      const reply = await request('marketplace', 'POST', '/api/v3/orders/status', { orders: part });
      if (reply.status !== 200) throw new WbError('protocol', `статусы сборочных заданий: неожиданный ответ ${reply.status}`, reply);
      for (const row of expectList(reply, 'статусы сборочных заданий', 'orders').list) {
        if (Number.isInteger(row?.id)) statuses.set(row.id, { supplierStatus: row.supplierStatus ?? null, wbStatus: row.wbStatus ?? null });
      }
    }
    return statuses;
  }

  /** Одна пачка остатков. 204 — принято; 409 — список товаров, которые WB не принял. */
  async function putStocksBatch(warehouseId, items) {
    const reply = await request('marketplace', 'PUT', `/api/v3/stocks/${warehouseId}`, {
      stocks: items.map(({ chrtId, amount }) => ({ chrtId, amount })),
    });
    if (reply.status !== 409) return { ok: true, rejected: [] };
    const rejected = [];
    let parsed = [];
    try {
      parsed = JSON.parse(reply.text);
    } catch {
      /* тело 409 не JSON: список ниже останется пустым, пачка пойдёт в неотправленные */
    }
    for (const group of Array.isArray(parsed) ? parsed : [parsed]) {
      for (const item of group?.data ?? []) {
        if (Number.isInteger(item?.chrtId)) rejected.push({ chrtId: item.chrtId, code: group.code ?? '', message: group.message ?? '' });
      }
    }
    return { ok: false, rejected, text: reply.text };
  }

  /**
   * Отправляет остатки пачками по очереди.
   * Не бросает ошибки WB: возвращает, что принято, что отклонено и что не отправлено.
   * «Принято» значит «WB ответил 204»; обновился ли остаток, показывает только перечитывание.
   * @param {number} warehouseId
   * @param {{chrtId: number, amount: number}[]} items
   */
  async function sendStocks(warehouseId, items) {
    for (const item of items) {
      if (!Number.isInteger(item.chrtId) || !Number.isInteger(item.amount) || item.amount < 0 || item.amount > MAX_AMOUNT) {
        throw new TypeError(`sendStocks: недопустимый элемент ${JSON.stringify(item)}`);
      }
    }
    const result = { accepted: [], rejected: [], unsent: [], error: null };
    const batches = chunk(items, batchSize);

    for (let b = 0; b < batches.length; b++) {
      let batch = batches[b];
      try {
        for (let round = 1; batch.length > 0; round++) {
          const reply = await putStocksBatch(warehouseId, batch);
          if (reply.ok) {
            result.accepted.push(...batch);
            break;
          }
          const bad = new Map(reply.rejected.map((r) => [r.chrtId, r]));
          const hit = batch.filter((item) => bad.has(item.chrtId));
          if (hit.length === 0) {
            // 409 на всю пачку без списка товаров: например, склад в обработке
            throw new WbError('conflict', `WB ответил 409 и не назвал товары: ${short(reply.text ?? '')}`, { status: 409, body: reply.text });
          }
          // Отклонённые — в отчёт. Остальные досылаем: API в варианте «observed» их уже применил (повтор безвреден),
          // а по документации WB мог отклонить всю пачку.
          result.rejected.push(...hit.map((item) => ({ ...item, code: bad.get(item.chrtId).code, message: bad.get(item.chrtId).message })));
          batch = batch.filter((item) => !bad.has(item.chrtId));
          if (batch.length > 0 && round >= MAX_409_ROUNDS) {
            // Товары названы, но каждый раз новые: дальше не досылаем, остаток пачки уйдёт в неотправленные
            throw new WbError(
              'conflict',
              `WB ${MAX_409_ROUNDS} раз подряд ответил 409 и каждый раз отклонял новые товары из пачки; отклонённые в отчёте, остальные ${batch.length} не отправлены`,
              { status: 409, body: reply.text },
            );
          }
        }
      } catch (err) {
        if (!(err instanceof WbError)) throw err;
        result.error = { kind: err.kind, status: err.status ?? null, message: err.message };
        result.unsent.push(...batch, ...batches.slice(b + 1).flat());
        logger.error('wb.send_stopped', { kind: err.kind, message: err.message, unsent: result.unsent.length });
        break;
      }
    }
    return result;
  }

  return { request, getWarehouses, listSizes, getStocks, putStocksBatch, sendStocks, listOrders, getOrderStatuses };
}
