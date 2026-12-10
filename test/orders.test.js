// Сборочные задания: чтение у WB (свой мок) и вычет заданий, созданных после выгрузки, из остатка файла.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FAKE_TOKEN } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';
import { createLogger } from '../src/logger.js';
import { WbError, createWbClient } from '../src/wbClient.js';

const VARIANTS = ['observed', 'docs'];
const WH = 1;
const at = (iso) => `2026-12-0${iso}Z`;
/** Задание для мока: размер n на складе wh, создано в день и время вида '4T10:00:00' (декабрь 2026). */
const order = (id, chrtId, created, extra = {}) => ({ id, warehouseId: WH, chrtId, skus: [`20000000000${chrtId}${chrtId}`], article: `A-${chrtId}`, createdAt: at(created), ...extra });

async function setup(t, { variant = 'observed', orders = [], ordersPageSize = 1000, ...mockOpts } = {}) {
  const mock = await startMockWb({ variant, token: FAKE_TOKEN, orders, ...mockOpts });
  t.after(() => mock.close());
  const client = createWbClient({
    token: FAKE_TOKEN,
    contentUrl: mock.url,
    marketplaceUrl: mock.url,
    timeoutMs: 3000,
    retry: { attempts: 2, baseMs: 1, maxMs: 5 },
    intervals: { marketplaceMs: 0, contentMs: 0 },
    ordersPageSize,
    logger: createLogger({ secrets: [FAKE_TOKEN] }),
  });
  return { mock, client };
}

describe('чтение сборочных заданий', () => {
  const five = [
    order(11, 1, '1T10:00:00', { supplierStatus: 'complete', wbStatus: 'sold' }),
    order(12, 2, '2T10:00:00', { supplierStatus: 'cancel', wbStatus: 'canceled_by_client' }),
    order(13, 3, '3T10:00:00', { supplierStatus: 'confirm' }),
    order(14, 4, '4T10:00:00'),
    order(15, 5, '5T10:00:00'),
  ];

  for (const variant of VARIANTS) {
    test(`мок «${variant}»: общий список читается страницами до конца, новые задания не теряются и не двоятся`, async (t) => {
      const { mock, client } = await setup(t, { variant, orders: five, ordersPageSize: 2 });
      const got = await client.listOrders();
      assert.deepEqual(got.map((o) => o.id).sort(), [11, 12, 13, 14, 15]);
      assert.deepEqual(
        mock.journal.map((e) => `${e.method} ${e.path}`),
        ['GET /api/v3/orders?limit=2&next=0', 'GET /api/v3/orders?limit=2&next=12', 'GET /api/v3/orders?limit=2&next=14', 'GET /api/v3/orders/new'],
      );
      assert.ok(!('supplierStatus' in got[0]) && !('status' in got[0]), 'в списках WB статусов нет');
    });

    test(`мок «${variant}»: ровно полная последняя страница не зацикливает чтение`, async (t) => {
      const { mock, client } = await setup(t, { variant, orders: five.slice(0, 4), ordersPageSize: 2 });
      assert.equal((await client.listOrders()).length, 4);
      assert.ok(mock.requests('GET', '/api/v3/orders?').length <= 3);
    });
  }

  test('dateFrom уходит в запрос, и мок отдаёт только задания не старше этого времени', async (t) => {
    const { mock, client } = await setup(t, { orders: five });
    const since = Date.parse(at('3T10:00:00')) / 1000;
    const got = await client.listOrders({ dateFrom: since });
    assert.equal(mock.journal[0].path, `/api/v3/orders?limit=1000&next=0&dateFrom=${since}`);
    // 13 создано ровно в это время, 14 и 15 позже; 11 и 12 раньше
    assert.deepEqual(got.map((o) => o.id).sort(), [13, 14, 15]);
  });

  test('задание, которого ещё нет в общем списке, берётся из списка новых', async (t) => {
    const { mock, client } = await setup(t, { orders: five });
    // общий список отдаёт только первые три задания, как будто новые в него ещё не попали
    mock.fail({ method: 'GET', path: '/api/v3/orders?', action: () => ({ status: 200, body: { next: 13, orders: mock.orders.slice(0, 3).map(({ id, warehouseId, chrtId, skus, createdAt }) => ({ id, warehouseId, chrtId, skus, createdAt })) } }) });
    assert.deepEqual((await client.listOrders()).map((o) => o.id).sort(), [11, 12, 13, 14, 15]);
  });

  test('курсор не двигается: чтение останавливается ошибкой, а не крутится вечно', async (t) => {
    const { mock, client } = await setup(t, { orders: five, ordersPageSize: 2 });
    mock.fail({ method: 'GET', path: 'next=12', times: 5, action: () => ({ status: 200, body: { next: 12, orders: [{ id: 13 }, { id: 14 }] } }) });
    await assert.rejects(client.listOrders(), (err) => err instanceof WbError && err.kind === 'protocol' && /курсор не двигается/.test(err.message));
  });

  test('ответ без списка orders — ошибка, а не «заданий нет»', async (t) => {
    const { mock, client } = await setup(t, { orders: five });
    mock.fail({ method: 'GET', path: '/api/v3/orders?', action: { status: 200, body: { message: 'ok' } } });
    await assert.rejects(client.listOrders(), (err) => err instanceof WbError && err.kind === 'protocol');
  });

  test('статусы заданий читаются отдельным запросом', async (t) => {
    const { client } = await setup(t, { orders: five });
    const statuses = await client.getOrderStatuses([11, 12, 13, 14, 999]);
    assert.deepEqual([...statuses], [
      [11, { supplierStatus: 'complete', wbStatus: 'sold' }],
      [12, { supplierStatus: 'cancel', wbStatus: 'canceled_by_client' }],
      [13, { supplierStatus: 'confirm', wbStatus: 'waiting' }],
      [14, { supplierStatus: 'new', wbStatus: 'waiting' }],
    ]);
  });
});
