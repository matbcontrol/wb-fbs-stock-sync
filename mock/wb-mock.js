// Мок WB для интеграционных тестов. Лежит вне test/, чтобы раннер не принял его за тест.
//
// Два варианта поведения при записи остатков:
//   'observed' — как API вёл себя на стенде при отладке:
//                неверное имя поля → 400; в пачке есть незнакомый размер → 409 со списком,
//                остальная пачка применяется;
//   'docs'     — как в документации WB:
//                неверные имена полей не проверяются → 204, остаток не меняется;
//                в пачке есть незнакомый размер → 409, вся пачка не применяется.
//
// Общее: проверка токена, лимит запросов с 429 и заголовками X-Ratelimit-*, постраничные карточки,
// чтение остатков по строке на баркод, журнал запросов и заказные сбои (fail).
import http from 'node:http';

const PROBLEM = { 'Content-Type': 'application/problem+json' };
const problem = (status, title, detail = '') => ({ title, detail, code: '', requestId: 'mock', origin: 'mock-wb', status, statusText: title });

/**
 * @param {object} [options]
 * @param {number} [options.port]                  порт; по умолчанию любой свободный
 * @param {'observed'|'docs'} [options.variant]
 * @param {string} [options.token]                 токен, который мок считает верным
 * @param {import('../src/rules.js').Size[]} [options.sizes]
 * @param {{id: number, name: string}[]} [options.warehouses]
 * @param {Record<number, Record<number, number>>} [options.stocks]  склад → chrtId → остаток
 * @param {number} [options.marketplaceIntervalMs] лимит: не чаще одного запроса за этот промежуток
 * @param {number} [options.contentIntervalMs]
 * @param {number} [options.retryAfterSec]         что отдавать в X-Ratelimit-Retry
 * @param {number[]} [options.rejectChrtIds]       размеры из карточек, которые WB не принимает при записи (409 NotFound)
 * @param {boolean} [options.omitZeroStocks]       не отдавать в чтении размеры с нулевым остатком (как размер без записи)
 */
export async function startMockWb({
  port = 0,
  variant = 'observed',
  token = 'mock-token',
  sizes = [],
  warehouses = [{ id: 1, name: 'Основной склад' }],
  stocks = {},
  marketplaceIntervalMs = 0,
  contentIntervalMs = 0,
  retryAfterSec = 1,
  omitZeroStocks = false,
  rejectChrtIds = [],
  newOrders = [],
  orders: givenOrders = [],
} = {}) {
  const rejectSet = new Set(rejectChrtIds);
  // Сборочные задания и поставки. newOrders — все новые; orders — с любым статусом и временем создания
  // (supplierStatus: new, confirm, complete, cancel; wbStatus: waiting, sold, canceled, canceled_by_client …).
  const makeOrder = (o) => ({
    requiredMeta: [],
    optionalMeta: [],
    skus: [],
    createdAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    wbStatus: 'waiting',
    ...o,
    supplierStatus: undefined,
    status: o.supplierStatus ?? 'new',
    supplyId: null,
    sgtin: null,
  });
  const orders = [...givenOrders, ...newOrders].map(makeOrder);
  // В списках заданий WB статусов нет: они отдаются отдельным методом
  const publicOrder = ({ status, supplierStatus, wbStatus, supplyId, sgtin, ...rest }) => rest;
  const supplies = [];
  const sizeByChrt = new Map(sizes.map((s) => [s.chrtId, s]));
  /** @type {Map<number, Map<number, number>>} */
  const stockByWarehouse = new Map(warehouses.map((w) => [w.id, new Map()]));
  for (const [wh, items] of Object.entries(stocks)) {
    for (const [chrtId, amount] of Object.entries(items)) stockByWarehouse.get(Number(wh)).set(Number(chrtId), amount);
  }

  // Карточки: размеры группируются по nmId, у каждой карточки своё время обновления.
  const cards = [];
  const cardByNm = new Map();
  for (const s of sizes) {
    if (!cardByNm.has(s.nmId)) {
      const card = {
        nmID: s.nmId,
        vendorCode: s.vendorCode,
        sizes: [],
        updatedAt: new Date(Date.UTC(2026, 11, 1) + cards.length * 1000).toISOString(),
      };
      cardByNm.set(s.nmId, card);
      cards.push(card);
    }
    cardByNm.get(s.nmId).sizes.push({ chrtID: s.chrtId, techSize: s.techSize, skus: s.skus });
  }

  const journal = [];
  const faults = [];
  const lastAt = { marketplace: -Infinity, content: -Infinity };
  const intervalMs = { marketplace: marketplaceIntervalMs, content: contentIntervalMs };

  function takeFault(method, path) {
    for (let i = 0; i < faults.length; i++) {
      const f = faults[i];
      const matches = (!f.method || f.method === method) && (!f.path || (f.path instanceof RegExp ? f.path.test(path) : path.includes(f.path)));
      if (!matches) continue;
      if (f.skip > 0) {
        f.skip--; // первые skip подходящих запросов пропускаем без сбоя
        continue;
      }
      if (--f.times <= 0) faults.splice(i, 1);
      return f.action;
    }
    return null;
  }

  function putStocks(warehouseId, body) {
    const stock = stockByWarehouse.get(warehouseId);
    if (!stock) return [404, { code: 'NotFound', message: 'Not found' }];
    const items = body?.stocks;
    if (!Array.isArray(items) || items.length < 1) return [400, { code: 'IncorrectRequestBody', message: 'Incorrect required body' }];
    if (items.length > 1000) return [409, [{ data: [], code: 'UploadDataLimit', message: 'Upload limit exceeded.' }]];
    const accepts = (chrtId) => sizeByChrt.has(chrtId) && !rejectSet.has(chrtId);
    const amountOk = (i) => Number.isInteger(i.amount) && i.amount >= 0 && i.amount <= 100000;
    const notFound = (list) => [
      409,
      [{ data: list.map((i) => ({ sku: '', chrtId: i.chrtId, amount: i.amount })), code: 'NotFound', message: 'Not found' }],
    ];

    if (variant === 'observed') {
      if (items.some((i) => i && typeof i === 'object' && 'sku' in i)) {
        return [400, { code: 'SKUUploadDisabled', message: "Uploading stock is not allowed by 'sku'. Please use the 'chrtId' key" }];
      }
      if (items.some((i) => !Number.isInteger(i?.chrtId) || !amountOk(i))) {
        return [400, { code: 'IncorrectRequestBody', message: 'Incorrect required body' }];
      }
      const unknown = items.filter((i) => !accepts(i.chrtId));
      for (const i of items) if (accepts(i.chrtId)) stock.set(i.chrtId, i.amount); // верная часть применяется
      return unknown.length > 0 ? notFound(unknown) : [204];
    }

    // 'docs': элементы с чужими именами полей молча пропускаются, ответ всё равно 204
    const usable = items.filter((i) => Number.isInteger(i?.chrtId) && Number.isInteger(i?.amount));
    if (usable.some((i) => !amountOk(i))) return [400, { code: 'IncorrectRequestBody', message: 'Incorrect required body' }];
    const unknown = usable.filter((i) => !accepts(i.chrtId));
    if (unknown.length > 0) return notFound(unknown); // вся пачка не применяется
    for (const i of usable) stock.set(i.chrtId, i.amount);
    return [204];
  }

  function route(method, path, body) {
    if (method === 'GET' && path === '/ping') return [200, { TS: new Date().toISOString(), Status: 'OK' }];
    if (method === 'GET' && path === '/api/v3/warehouses') {
      return [200, warehouses.map((w) => ({ name: w.name, officeId: 1, id: w.id, cargoType: 1, deliveryType: 1, isDeleting: false, isProcessing: false }))];
    }
    if (method === 'POST' && path.startsWith('/content/v2/get/cards/list')) {
      const cursor = body?.settings?.cursor ?? {};
      const limit = cursor.limit ?? 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return [400, { title: 'bad request', detail: 'limit' }];
      const after = (c) => !cursor.updatedAt || c.updatedAt > cursor.updatedAt || (c.updatedAt === cursor.updatedAt && c.nmID > cursor.nmID);
      const page = cards.filter(after).slice(0, limit);
      const tail = page[page.length - 1];
      return [200, { cards: page, cursor: { updatedAt: tail?.updatedAt ?? cursor.updatedAt ?? '', nmID: tail?.nmID ?? cursor.nmID ?? 0, total: page.length } }];
    }
    // Сборочные задания, поставки и коды маркировки
    if (method === 'GET' && path === '/api/v3/orders/new') {
      return [200, { orders: orders.filter((o) => o.status === 'new').map(publicOrder) }];
    }
    // Общий список заданий: по возрастанию id, страницами через next, с отбором по времени создания
    if (method === 'GET' && path.startsWith('/api/v3/orders?')) {
      const query = new URLSearchParams(path.slice(path.indexOf('?') + 1));
      const limit = Number(query.get('limit'));
      const next = Number(query.get('next') ?? 0);
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000 || !Number.isInteger(next)) return [400, { code: 'IncorrectParameter', message: 'Incorrect parameter' }];
      const from = query.has('dateFrom') ? Number(query.get('dateFrom')) * 1000 : -Infinity;
      const to = query.has('dateTo') ? Number(query.get('dateTo')) * 1000 : Infinity;
      const matching = orders
        .filter((o) => o.id > next && Date.parse(o.createdAt) >= from && Date.parse(o.createdAt) <= to)
        .sort((a, b) => a.id - b.id);
      const page = matching.slice(0, limit);
      const last = page.length > 0 ? page[page.length - 1].id : next;
      // вариант «observed» отдаёт next и на последней странице (так вёл себя стенд: неполная страница, а next равен id последнего);
      // вариант «по документации» на последней странице отдаёт 0
      return [200, { next: variant === 'observed' || matching.length > limit ? last : 0, orders: page.map(publicOrder) }];
    }
    if (method === 'POST' && path === '/api/v3/orders/status') {
      if (!Array.isArray(body?.orders) || body.orders.length < 1 || body.orders.length > 1000) return [400, { code: 'IncorrectRequestBody', message: 'Incorrect required body' }];
      return [
        200,
        {
          orders: body.orders
            .map((id) => orders.find((o) => o.id === id))
            .filter(Boolean)
            .map((o) => ({ id: o.id, supplierStatus: o.status, wbStatus: o.wbStatus })),
        },
      ];
    }
    if (method === 'POST' && path === '/api/v3/supplies') {
      const id = `WB-GI-${1000 + supplies.length + 1}`;
      supplies.push({ id, name: body?.name ?? '', done: false, orders: [] });
      return [201, { id }];
    }
    const sup = /^\/api\/v3\/supplies\/([^/]+)$/.exec(path);
    if (sup && method === 'GET') {
      const found = supplies.find((s) => s.id === decodeURIComponent(sup[1]));
      return found ? [200, { id: found.id, name: found.name, done: found.done }] : [404, { code: 'NotFound', message: 'Not found' }];
    }
    const add = /^\/api\/marketplace\/v3\/supplies\/([^/]+)\/orders$/.exec(path);
    if (add && method === 'PATCH') {
      const found = supplies.find((s) => s.id === decodeURIComponent(add[1]));
      if (!found) return [404, { code: 'NotFound', message: 'Not found' }];
      if (found.done) return [409, { code: 'SupplyClosed', message: 'Supply is closed' }];
      for (const id of body?.orders ?? []) {
        const order = orders.find((o) => o.id === id);
        if (!order) return [404, { code: 'NotFound', message: 'Order not found' }];
        order.status = 'confirm';
        order.supplyId = found.id;
        if (!found.orders.includes(id)) found.orders.push(id);
      }
      return [204];
    }
    const sgtin = /^\/api\/v3\/orders\/(\d+)\/meta\/sgtin$/.exec(path);
    if (sgtin && method === 'PUT') {
      const order = orders.find((o) => o.id === Number(sgtin[1]));
      if (!order) return [404, { code: 'NotFound', message: 'Not found' }];
      // как в документации: код можно закрепить только за заданием в статусе confirm
      if (order.status !== 'confirm') return [409, { code: 'IncorrectOrderStatus', message: 'Order status is not confirm' }];
      if (!Array.isArray(body?.sgtins) || body.sgtins.length < 1) return [400, { code: 'IncorrectRequestBody', message: 'Incorrect required body' }];
      order.sgtin = body.sgtins;
      return [204];
    }
    if (method === 'POST' && path === '/api/marketplace/v3/orders/meta') {
      return [
        200,
        {
          orders: (body?.orders ?? []).map((id) => {
            const order = orders.find((o) => o.id === id);
            return { id, metaDetails: (order?.requiredMeta ?? []).map((key) => ({ key, value: key === 'sgtin' ? (order.sgtin ?? null) : null, decision: 'required' })) };
          }),
        },
      ];
    }

    const m = /^\/api\/v3\/stocks\/(\d+)$/.exec(path);
    if (m && method === 'POST') {
      const stock = stockByWarehouse.get(Number(m[1]));
      if (!stock) return [404, { code: 'NotFound', message: 'Not found' }];
      const ids = body?.chrtIds;
      if (!Array.isArray(ids) || ids.length > 1000) return [400, { code: 'IncorrectRequestBody', message: 'Incorrect required body' }];
      const rows = [];
      for (const id of ids) {
        if (!stock.has(id)) continue;
        if (omitZeroStocks && stock.get(id) === 0) continue;
        const copies = Math.max(1, sizeByChrt.get(id)?.skus.length ?? 1); // по строке на баркод
        for (let k = 0; k < copies; k++) rows.push({ chrtId: id, amount: stock.get(id) });
      }
      return [200, { stocks: rows }];
    }
    if (m && method === 'PUT') return putStocks(Number(m[1]), body);
    return [404, problem(404, 'path not found')];
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body;
      try {
        body = raw === '' ? undefined : JSON.parse(raw);
      } catch {
        body = undefined;
      }
      const path = req.url;
      const entry = { n: journal.length + 1, method: req.method, path, at: Date.now(), body, raw, authorization: req.headers.authorization, status: null };
      journal.push(entry);

      const send = (status, payload, headers = {}) => {
        entry.status = status;
        const text = payload === undefined ? '' : typeof payload === 'string' ? payload : JSON.stringify(payload);
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(text);
      };

      const fault = takeFault(req.method, path);
      if (fault === 'hang') {
        entry.status = 'hang'; // не отвечаем вовсе: клиент должен уйти по таймауту
        return;
      }
      if (fault === 'drop') {
        entry.status = 'drop';
        req.socket.destroy();
        return;
      }
      if (fault === 'apply-then-drop') {
        route(req.method, path, body); // запрос применён, но ответ до клиента не дошёл
        entry.status = 'applied+drop';
        req.socket.destroy();
        return;
      }
      if (fault === 'echo-auth') {
        // прокси по дороге вернул страницу ошибки и вписал в неё наш заголовок
        return send(502, `<html><body>upstream failed, request header Authorization: ${req.headers.authorization}</body></html>`, { 'Content-Type': 'text/html' });
      }
      if (fault && typeof fault === 'object' && fault.delayMs) {
        // медленный WB: отвечает как обычно, но с задержкой
        setTimeout(() => {
          const [status, payload] = route(req.method, path, body);
          send(status, payload, { 'X-Ratelimit-Remaining': '0' });
        }, fault.delayMs);
        return;
      }
      if (typeof fault === 'function') {
        const made = fault({ method: req.method, path, body }); // ответ зависит от запроса
        return send(made.status, made.body, made.headers ?? {});
      }
      if (fault) return send(fault.status, fault.body ?? problem(fault.status, 'mock fault'), fault.headers ?? {});

      if (req.headers.authorization !== token) return send(401, problem(401, 'unauthorized', 'token problem'), PROBLEM);

      const category = path.startsWith('/content/') ? 'content' : 'marketplace';
      if (path !== '/ping' && intervalMs[category] > 0) {
        if (entry.at - lastAt[category] < intervalMs[category]) {
          return send(429, problem(429, 'too many requests', `limited by ${category}`), {
            ...PROBLEM,
            'X-Ratelimit-Retry': String(retryAfterSec),
            'X-Ratelimit-Limit': '1',
            'X-Ratelimit-Reset': String(retryAfterSec),
          });
        }
        lastAt[category] = entry.at;
      }

      const [status, payload] = route(req.method, path, body);
      send(status, payload, { 'X-Ratelimit-Remaining': '0' });
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    variant,
    journal,
    /** Заказать сбой: {method?, path?, skip?, times?, action: 'hang'|'drop'|'apply-then-drop'|'echo-auth'|{status, body?, headers?}|{delayMs}|(req) => ({status, body})} */
    fail({ method, path, skip = 0, times = 1, action }) {
      faults.push({ method, path, skip, times, action });
    },
    /** Снять все заказанные сбои. */
    /** Сборочные задания и поставки, как их видит WB. */
    orders,
    supplies,
    /** Пришло новое задание. Как настоящий WB, мок сам уменьшает остаток размера на складе задания (reserve: false — не уменьшать). */
    addOrder(order, { reserve = true } = {}) {
      const created = makeOrder(order);
      orders.push(created);
      const stock = stockByWarehouse.get(created.warehouseId);
      if (reserve && stock?.get(created.chrtId) > 0) stock.set(created.chrtId, stock.get(created.chrtId) - 1);
      return created;
    },
    /** Сменить статус задания: например, ('cancel', 'canceled_by_client'). */
    setOrderStatus(id, supplierStatus, wbStatus) {
      const order = orders.find((o) => o.id === id);
      order.status = supplierStatus;
      if (wbStatus !== undefined) order.wbStatus = wbStatus;
    },
    clearFaults() {
      faults.length = 0;
    },
    stock: (warehouseId, chrtId) => stockByWarehouse.get(warehouseId)?.get(chrtId),
    stocks: (warehouseId) => new Map(stockByWarehouse.get(warehouseId)),
    /** Заменить остатки склада целиком (например, откатить к исходным). */
    resetStocks(warehouseId, items) {
      const stock = stockByWarehouse.get(warehouseId);
      stock.clear();
      for (const [chrtId, amount] of items) stock.set(Number(chrtId), amount);
    },
    requests: (method, pathPart = '') => journal.filter((e) => e.method === method && e.path.includes(pathPart)),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
