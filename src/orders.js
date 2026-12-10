// Сборочные задания, созданные после выгрузки. Складская программа о них ещё не знает: товар в файле числится,
// а продан уже. Поэтому на WB должно стоять «число из файла минус такие задания».
//
// Что считаем: задание создано не раньше времени выгрузки и не отменено. Собранные и отгруженные задания
// тоже считаем: товар со склада ушёл, а в файле он остался. Отменённое задание не считаем: товар на складе.

/** Статусы, при которых товар остался на складе продавца. */
const CANCELLED_SUPPLIER = new Set(['cancel']);
const CANCELLED_WB = new Set(['canceled', 'canceled_by_client']);

export const isCancelled = (status) => CANCELLED_SUPPLIER.has(status?.supplierStatus) || CANCELLED_WB.has(status?.wbStatus);

/**
 * Читает задания, созданные не раньше sinceMs, вместе со статусами.
 * С cache: true результат запоминается до reset(): так за один тик задания читаются один раз на все склады.
 * @param {{client: ReturnType<import('./wbClient.js').createWbClient>, cache?: boolean}} deps
 */
export function createOrdersReader({ client, cache = false }) {
  let kept = null;

  /** @param {number} sinceMs  время выгрузки */
  async function since(sinceMs) {
    if (cache && kept && kept.sinceMs === sinceMs) return kept.orders;
    const all = await client.listOrders({ dateFrom: Math.floor(sinceMs / 1000) });
    // Отбор по времени делаем сами: на отбор на стороне WB не полагаемся. Задание без понятного времени
    // создания считаем созданным после выгрузки: лишний вычет безопаснее пропущенного.
    const fresh = all.filter((o) => {
      const created = Date.parse(o?.createdAt);
      return Number.isNaN(created) || created >= sinceMs;
    });
    const statuses = fresh.length > 0 ? await client.getOrderStatuses(fresh.map((o) => o.id)) : new Map();
    const orders = fresh.map((o) => {
      const status = statuses.get(o.id) ?? null; // статуса нет — считаем задание действующим
      return {
        id: o.id,
        warehouseId: o.warehouseId,
        chrtId: Number.isInteger(o.chrtId) ? o.chrtId : null,
        skus: Array.isArray(o.skus) ? o.skus.map(String) : [],
        createdAt: o.createdAt ?? null,
        supplierStatus: status?.supplierStatus ?? null,
        wbStatus: status?.wbStatus ?? null,
        cancelled: isCancelled(status),
      };
    });
    if (cache) kept = { sinceMs, orders };
    return orders;
  }

  return {
    since,
    reset() {
      kept = null;
    },
  };
}

/**
 * Сколько заданий приходится на каждый размер склада.
 * Размер задания берём по chrtId, а если его нет — по баркоду из skus.
 * @param {Awaited<ReturnType<ReturnType<typeof createOrdersReader>['since']>>} orders
 * @param {{warehouseId: number, sizes: import('./rules.js').Size[]}} opts
 */
export function countReserved(orders, { warehouseId, sizes }) {
  const known = new Set(sizes.map((s) => s.chrtId));
  const byBarcode = new Map();
  for (const size of sizes) for (const sku of size.skus ?? []) byBarcode.set(String(sku), size.chrtId);

  /** @type {Map<number, number>} */
  const byChrt = new Map();
  const unmatched = [];
  let counted = 0;
  let cancelled = 0;
  for (const order of orders) {
    if (order.warehouseId !== warehouseId) continue;
    if (order.cancelled) {
      cancelled++;
      continue;
    }
    let chrtId = order.chrtId !== null && known.has(order.chrtId) ? order.chrtId : null;
    if (chrtId === null) {
      const sku = order.skus.find((s) => byBarcode.has(s));
      if (sku !== undefined) chrtId = byBarcode.get(sku);
    }
    if (chrtId === null) {
      unmatched.push({ id: order.id, chrtId: order.chrtId, skus: order.skus });
      continue;
    }
    byChrt.set(chrtId, (byChrt.get(chrtId) ?? 0) + 1);
    counted++;
  }
  return { byChrt, counted, cancelled, unmatched };
}
