// Вычет сборочных заданий на демо-данных: выгрузка, остатки и задания вокруг времени выгрузки из test/fixtures.
// Первая версия сервиса ставила на WB число из файла и не вычитала задания, созданные после выгрузки:
// на таких размерах остаток оказывался завышен на число заданий. Этот тест держит исправление.
// Ожидаемые числа считает генератор (scripts/make-demo-data.js), проход идёт на своём моке WB.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FAKE_TOKEN, MAIN, SECOND, manifest, sampleCsv, sampleCsvByWarehouse, sampleOrders, sampleSizes, sampleWbStocks, sampleWbStocksSecond } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';
import { buildConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createState } from '../src/state.js';
import { createSync } from '../src/sync.js';
import { createWbClient } from '../src/wbClient.js';

const EXPORT_AT = Date.parse(manifest.exportAt);
const NOW = EXPORT_AT + 45 * 60_000; // проход через 45 минут после выгрузки: все задания демо-данных уже пришли
const O = manifest.orders;

async function setup(t, { settings = {}, csv = sampleCsv, warehouse = MAIN } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-deduct-demo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'exchange', 'stocks.csv');
  mkdirSync(path.dirname(file));
  writeFileSync(file, csv);
  utimesSync(file, new Date(EXPORT_AT), new Date(EXPORT_AT));

  const mock = await startMockWb({
    token: FAKE_TOKEN,
    sizes: sampleSizes,
    warehouses: [{ id: MAIN.id, name: MAIN.wbName }, { id: SECOND.id, name: SECOND.wbName }],
    stocks: { [MAIN.id]: Object.fromEntries(sampleWbStocks), [SECOND.id]: Object.fromEntries(sampleWbStocksSecond) },
    orders: sampleOrders,
  });
  t.after(() => mock.close());
  const config = buildConfig({
    WB_TOKEN: FAKE_TOKEN,
    WB_CONTENT_API: mock.url,
    WB_MARKETPLACE_API: mock.url,
    WB_WAREHOUSE_ID: String(warehouse.id),
    STOCKS_FILE: file,
    STATE_DIR: path.join(dir, 'state'),
    LOG_DIR: path.join(dir, 'logs'),
    FILE_SETTLE_MS: '0',
    OTHER_WAREHOUSES_CHECK_SEC: '0',
    ORDERS_EXPORT_LAG_MIN: '0', // порог ровно по времени файла; запас по умолчанию проверяется отдельно
    ...settings,
  });
  const logger = createLogger({ secrets: [FAKE_TOKEN] });
  const client = createWbClient({
    token: config.token,
    contentUrl: config.contentUrl,
    marketplaceUrl: config.marketplaceUrl,
    timeoutMs: 5000,
    intervals: { marketplaceMs: 0, contentMs: 0 },
    logger,
  });
  const sync = createSync({ config, client, logger, changeLog: createLogger({ dir: config.logDir, fileName: 'changes.log' }), state: createState(config.stateDir), now: () => NOW });
  return { mock, sync };
}

/** Размеры с вычетом из итога прохода в том виде, в каком их считает генератор. */
const deductedOf = (result) =>
  result.report.deducted
    .map(({ chrtId, vendorCode, techSize, fileAmount, reserved, target }) => ({ chrtId, vendorCode, techSize, fileAmount, reserved, target }))
    .sort((a, b) => a.chrtId - b.chrtId);

describe('демо-данные: задания вокруг времени выгрузки', () => {
  test('в данных есть задания до и после выгрузки, отменённые, на оба склада', () => {
    assert.equal(sampleOrders.length, O.total);
    const main = sampleOrders.filter((o) => o.warehouseId === MAIN.id);
    assert.equal(main.length, O.main.total);
    assert.equal(main.filter((o) => Date.parse(o.createdAt) < EXPORT_AT).length, O.main.beforeExport);
    assert.equal(main.filter((o) => Date.parse(o.createdAt) >= EXPORT_AT).length, O.main.afterExport);
    assert.ok(O.main.beforeExport > 0 && O.main.cancelled > 0 && O.main.deducted.length > 10);
    assert.equal(sampleOrders.filter((o) => o.warehouseId === SECOND.id).length, O.second.total);
  });

  test('план с вычетом отличается от плана без вычета ровно на размерах с заданиями после выгрузки', async (t) => {
    const before = await (await setup(t, { settings: { ORDERS_DEDUCT: 'off' } })).sync.runPass({ mode: 'dry-run' });
    const after = await (await setup(t)).sync.runPass({ mode: 'dry-run' });
    assert.equal(before.status, 'dry_run', before.message);
    assert.equal(after.status, 'dry_run', after.message);
    assert.equal(before.counts.toChange, manifest.plan.toChange, 'без вычета: обычная разница файла и WB');
    assert.deepEqual(after.orders, {
      enabled: true,
      since: new Date(EXPORT_AT).toISOString(),
      counted: O.main.counted,
      sizes: O.main.sizes,
      cancelled: O.main.cancelled,
      unmatched: O.main.unmatched,
      notInFile: O.main.notInFile,
    });
    assert.deepEqual(deductedOf(after), O.main.deducted);

    const wb = new Map(sampleWbStocks);
    const target = (result) => {
      const byChrt = new Map(result.changes.map((c) => [c.chrtId, c.to]));
      return (chrtId) => byChrt.get(chrtId) ?? wb.get(chrtId) ?? 0; // размера нет в плане — остаётся то, что на WB
    };
    const [oldTarget, newTarget] = [target(before), target(after)];
    const differs = sampleSizes.map((s) => s.chrtId).filter((id) => oldTarget(id) !== newTarget(id));
    assert.deepEqual(differs.sort((a, b) => a - b), O.main.deducted.map((d) => d.chrtId));
    for (const d of O.main.deducted) assert.equal(newTarget(d.chrtId), d.target, `${d.vendorCode} ${d.techSize}: файл минус задания`);
  });

  test('особые случаи: заданий больше товара, задание без chrtId, отменённые, за секунды до выгрузки', async (t) => {
    const result = await (await setup(t)).sync.runPass({ mode: 'dry-run' });
    const byChrt = new Map(result.report.deducted.map((d) => [d.chrtId, d]));
    const clamped = byChrt.get(O.main.clampedToZero.chrtId);
    assert.deepEqual([clamped.fileAmount, clamped.reserved, clamped.target], [1, 2, 0], 'остаток ноль, а не минус один');
    assert.equal(byChrt.get(O.main.byBarcodeOnly.chrtId).reserved, 1, 'размер найден по баркоду');
    for (const c of O.main.cancelledOnly) assert.equal(byChrt.has(c.chrtId), false, 'отменённое задание не вычитается');
    assert.equal(byChrt.has(O.main.withinLag.chrtId), false, 'создано до времени файла: без запаса не считается');
  });

  test('запас по умолчанию (5 минут до времени файла) захватывает задание, созданное за секунды до выгрузки', async (t) => {
    const result = await (await setup(t, { settings: { ORDERS_EXPORT_LAG_MIN: undefined } })).sync.runPass({ mode: 'dry-run' });
    const lag = O.main.withinLag;
    assert.equal(result.report.deducted.length, O.main.deducted.length + 1);
    const one = result.report.deducted.find((d) => d.chrtId === lag.chrtId);
    assert.deepEqual([one.fileAmount, one.reserved, one.target], [lag.fileAmount, 1, lag.fileAmount - 1]);
  });

  test('запись с вычетом: на WB стоит «файл минус задания», второй склад не тронут', async (t) => {
    const { mock, sync } = await setup(t);
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.equal(result.guard, null);
    for (const d of O.main.deducted) assert.equal(mock.stock(MAIN.id, d.chrtId), d.target, `${d.vendorCode} ${d.techSize}`);
    assert.ok(mock.requests('PUT').every((p) => p.path === `/api/v3/stocks/${MAIN.id}`));
    assert.deepEqual([...mock.stocks(SECOND.id)], sampleWbStocksSecond);
  });
});

describe('демо-данные: выгрузка с колонкой «склад»', () => {
  const sorted = (list) => [...list].sort((a, b) => a.name.localeCompare(b.name));

  test('основной склад из общей выгрузки даёт то же, что выгрузка по одному складу', async (t) => {
    const { sync } = await setup(t, { csv: sampleCsvByWarehouse, settings: { CSV_WAREHOUSE_NAME: MAIN.name } });
    const result = await sync.runPass({ mode: 'dry-run' });
    assert.equal(result.status, 'dry_run', result.message);
    assert.equal(result.file.rows, manifest.byWarehouse.main.rows + manifest.byWarehouse.rowsWithoutWarehouse);
    assert.equal(result.counts.desired, manifest.counts.desired);
    assert.deepEqual(sorted(result.file.otherWarehouseRows), sorted(manifest.byWarehouse.main.otherWarehouses));
    assert.deepEqual(deductedOf(result), O.main.deducted);
    assert.equal(result.report.issues.length, manifest.counts.issues + manifest.byWarehouse.rowsWithoutWarehouse);
  });

  test('второй склад: свои строки, свои остатки, свои задания', async (t) => {
    const settings = { CSV_WAREHOUSE_NAME: SECOND.name };
    const plain = await (await setup(t, { csv: sampleCsvByWarehouse, warehouse: SECOND, settings: { ...settings, ORDERS_DEDUCT: 'off' } })).sync.runPass({ mode: 'dry-run' });
    assert.equal(plain.status, 'dry_run', plain.message);
    assert.equal(plain.counts.desired, manifest.byWarehouse.second.desired);
    assert.equal(plain.counts.toChange, manifest.byWarehouse.second.toChange);
    assert.deepEqual(sorted(plain.file.otherWarehouseRows), sorted(manifest.byWarehouse.second.otherWarehouses));

    const { mock, sync } = await setup(t, { csv: sampleCsvByWarehouse, warehouse: SECOND, settings });
    const result = await sync.runPass({ confirmCode: plain.file.code });
    assert.equal(result.status, 'ok', result.message);
    assert.deepEqual(deductedOf(result), O.second.deducted);
    assert.equal(result.orders.counted, O.second.counted);
    assert.equal(result.orders.cancelled, O.second.cancelled);
    for (const d of O.second.deducted) assert.equal(mock.stock(SECOND.id, d.chrtId), d.target);
    assert.ok(mock.requests('PUT').every((p) => p.path === `/api/v3/stocks/${SECOND.id}`));
  });
});
