// Маркированные сборочные задания: проход на своём моке WB. В сеть тесты не ходят.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FAKE_TOKEN } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';
import { buildConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { createMarking, parseCodes } from '../src/marking.js';
import { renderPage } from '../src/page.js';
import { buildStatusModel } from '../src/status.js';
import { createState } from '../src/state.js';
import { formatMarking } from '../src/summary.js';
import { createWbClient } from '../src/wbClient.js';

const WH = 1;
const GS = '\u001d';
// Коды того же вида, что в файле кодов маркировки: 01 + GTIN (баркод с ведущим нулём) + 21 + серийный номер, GS, 93 + хвост
const code = (barcode, serial) => `010${barcode}21${serial}${GS}93abcd`;
const A = '4600000000031'; // баркод товара DM-0338, размер 1
const B = '4600000000048'; // баркод товара DM-0327
const C = '4600000000055'; // баркод товара DM-0338, размер 2
const ORDERS = [
  { id: 5001, article: 'DM-0338', warehouseId: WH, skus: [A], requiredMeta: ['sgtin'] },
  { id: 5002, article: 'DM-0327', warehouseId: WH, skus: [B], requiredMeta: ['sgtin'] },
  { id: 5003, article: 'DM-0338', warehouseId: WH, skus: [C], requiredMeta: ['sgtin'] },
  { id: 6001, article: 'DM-0001', warehouseId: WH, skus: ['2000000000011'], requiredMeta: [] }, // обычное задание
  { id: 7001, article: 'DM-0338', warehouseId: 2, skus: [A], requiredMeta: ['sgtin'] }, // чужой склад
];

async function setup(t, { codes = [code(A, 'S1'), code(B, 'S2'), code(C, 'S3')], orders = ORDERS } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-marking-'));
  mkdirSync(path.join(dir, 'exchange'));
  const codesFile = path.join(dir, 'exchange', 'marking-codes.txt');
  const putCodes = (list) => writeFileSync(codesFile, list.map((c) => `${c}\r\n`).join(''));
  if (codes !== null) putCodes(codes);
  const mock = await startMockWb({ token: FAKE_TOKEN, newOrders: orders, warehouses: [{ id: WH, name: 'Основной склад' }, { id: 2, name: 'Склад Северный' }] });
  t.after(async () => {
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  const config = buildConfig({
    WB_TOKEN: FAKE_TOKEN,
    WB_CONTENT_API: mock.url,
    WB_MARKETPLACE_API: mock.url,
    WB_WAREHOUSE_ID: String(WH),
    STATE_DIR: path.join(dir, 'state'),
    CODES_FILE: codesFile,
  });
  const logger = createLogger({ secrets: [FAKE_TOKEN] });
  const make = () => {
    const client = createWbClient({
      token: config.token,
      contentUrl: mock.url,
      marketplaceUrl: mock.url,
      timeoutMs: 3000,
      retry: { attempts: 2, baseMs: 1, maxMs: 5 },
      intervals: { marketplaceMs: 0, contentMs: 0 },
      logger,
    });
    // новый объект состояния, как после перезапуска сервиса: читается с диска
    return createMarking({ config, client, state: createState(config.stateDir), logger });
  };
  const state = createState(config.stateDir);
  const writes = () => mock.journal.filter((e) => ['POST /api/v3/supplies', 'PATCH', 'PUT'].some((p) => `${e.method} ${e.path}`.startsWith(p)));
  return { mock, make, state, putCodes, writes, order: (id) => mock.orders.find((o) => o.id === id) };
}

describe('страница состояния: маркированные задания', () => {
  const holderBase = { lastResult: null, crash: null, startedAt: new Date().toISOString(), passRunning: false, passesRun: 1, skippedTicks: 0 };
  const savedBase = { lastApplied: null, pending: null, confirmed: null, lastPass: null };
  const config = buildConfig({ WB_TOKEN: FAKE_TOKEN, WB_CONTENT_API: 'https://c.example.test', WB_MARKETPLACE_API: 'https://m.example.test', WB_WAREHOUSE_ID: '7' });

  test('задание без кода видно как «нет кода маркировки»; текст из WB экранируется', async (t) => {
    const orders = [...ORDERS.slice(0, 2), { id: 5003, article: '<script>alert(1)</script>', warehouseId: WH, skus: [C], requiredMeta: ['sgtin'] }];
    const { make } = await setup(t, { orders, codes: [code(A, 'S1'), code(B, 'S2')] });
    const marking = await make().run();
    const model = buildStatusModel({ config, holder: { ...holderBase, marking }, saved: savedBase, fileStat: null, now: Date.now() });
    const page = renderPage(model);
    assert.match(page, /<h2>Маркированные задания<\/h2>/);
    assert.match(page, /Нет кода маркировки: 1\./);
    assert.match(page, /<td>5003<\/td><td>&lt;script&gt;alert\(1\)&lt;\/script&gt;<\/td><td>нет кода маркировки<\/td>/);
    assert.match(page, /<td>5001<\/td><td>DM-0338<\/td><td>код приложен<\/td>/);
    assert.match(page, /Поставка: WB-GI-\d+\. Сервис её не закрывает/);
    assert.ok(!page.includes('<script>'));
    assert.ok(!page.includes(FAKE_TOKEN));
    assert.equal(model.marking.orders.length, 3);
  });

  test('после перезапуска страница показывает записанное состояние; без заданий блока нет', async (t) => {
    const { make, state } = await setup(t);
    await make().run();
    const model = buildStatusModel({ config, holder: holderBase, saved: state.load(), fileStat: null, now: Date.now() });
    const page = renderPage(model);
    assert.match(page, /<td>5002<\/td><td>DM-0327<\/td><td>код приложен<\/td>/);
    assert.match(page, /Сервис перезапускался: показано записанное состояние/);
    assert.ok(!page.includes(GS), 'сам код из состояния на страницу не выводится');
    const empty = renderPage(buildStatusModel({ config, holder: holderBase, saved: savedBase, fileStat: null, now: Date.now() }));
    assert.ok(!empty.includes('Маркированные задания'));
  });
});

describe('разбор файла кодов', () => {
  test('по коду в строке, GS-разделитель сохраняется, GTIN даёт баркод товара', () => {
    const codes = parseCodes(`${code(A, 'RW7')}\r\n\r\n${code(B, 'u7W')}\r\n${code(A, 'RW7')}\r\nбез-gtin\r\n`);
    assert.equal(codes.length, 3, 'пустые строки и повторы убраны');
    assert.deepEqual(codes[0], { code: `010${A}21RW7${GS}93abcd`, gtin: `0${A}`, barcode: A });
    assert.equal(codes[2].barcode, null);
  });
});

describe('маркированные задания', () => {
  test('одна поставка на все задания; порядок: код в состояние, задание в поставку, код к заданию; обычные и чужие задания не тронуты', async (t) => {
    const { mock, make, state, order } = await setup(t);
    const result = await make().run();
    assert.equal(result.error, null, result.message);
    assert.deepEqual(result.counts, { marked: 3, done: 3, noCode: 0, inProgress: 0, errors: 0 });
    assert.equal(mock.supplies.length, 1);
    const supplyId = mock.supplies[0].id;
    assert.deepEqual(mock.supplies[0].orders, [5001, 5002, 5003]);
    assert.equal(mock.supplies[0].done, false, 'поставку сервис не закрывает');
    assert.deepEqual([order(5001).sgtin, order(5002).sgtin, order(5003).sgtin], [[code(A, 'S1')], [code(B, 'S2')], [code(C, 'S3')]]);
    // обычное задание и задание чужого склада остались новыми
    assert.deepEqual([order(6001).status, order(6001).supplyId, order(7001).status], ['new', null, 'new']);
    // запросы на запись: создать поставку, затем по каждому заданию — в поставку и код
    const writes = mock.journal.filter((e) => e.method !== 'GET' && !e.path.endsWith('/orders/meta')).map((e) => `${e.method} ${e.path}`);
    assert.deepEqual(writes, [
      'POST /api/v3/supplies',
      `PATCH /api/marketplace/v3/supplies/${supplyId}/orders`,
      'PUT /api/v3/orders/5001/meta/sgtin',
      `PATCH /api/marketplace/v3/supplies/${supplyId}/orders`,
      'PUT /api/v3/orders/5002/meta/sgtin',
      `PATCH /api/marketplace/v3/supplies/${supplyId}/orders`,
      'PUT /api/v3/orders/5003/meta/sgtin',
    ]);
    assert.ok(!mock.journal.some((e) => e.path.includes('/deliver') || e.method === 'DELETE'), 'в доставку не передаём, ничего не удаляем');
    // GS-разделитель ушёл в JSON экранированным, как требует документация
    assert.ok(mock.journal.find((e) => e.path.endsWith('/5001/meta/sgtin')).raw.includes('\\u001d'));
    const saved = state.load().marking;
    assert.equal(saved.supplyId, supplyId);
    assert.deepEqual(Object.values(saved.orders).map((o) => o.step), ['done', 'done', 'done']);
    assert.match(formatMarking(result), /задание 5001 DM-0338: код приложен, код 0104600000000031\S+, поставка WB-GI-/);
  });

  test('после перезапуска вторая поставка не создаётся; повторный проход ничего не пишет', async (t) => {
    const { mock, make, writes } = await setup(t);
    await make().run();
    const before = writes().length;
    const again = await make().run(); // новый процесс: состояние прочитано с диска
    assert.deepEqual(again.counts, { marked: 3, done: 3, noCode: 0, inProgress: 0, errors: 0 });
    assert.equal(mock.supplies.length, 1);
    assert.equal(writes().length, before, 'ни одной записи');
  });

  test('кода для задания нет: в поставку не добавляем, показываем «нет кода маркировки»; код допечатали — прикладываем', async (t) => {
    const { mock, make, putCodes, order } = await setup(t, { codes: [code(A, 'S1'), code(B, 'S2'), code('4600000000062', 'X9')] });
    const first = await make().run();
    assert.deepEqual(first.counts, { marked: 3, done: 2, noCode: 1, inProgress: 0, errors: 0 });
    assert.deepEqual([order(5003).status, order(5003).supplyId, order(5003).sgtin], ['new', null, null], 'задание без кода не тронуто');
    assert.deepEqual(mock.supplies[0].orders, [5001, 5002]);
    assert.match(formatMarking(first), /задание 5003 DM-0338: нет кода маркировки/);
    // лишний код от другого товара никому не достался
    assert.ok(!mock.orders.some((o) => JSON.stringify(o.sgtin ?? '').includes('X9')));

    putCodes([code(A, 'S1'), code(B, 'S2'), code('4600000000062', 'X9'), code(C, 'S3')]); // код допечатали
    const second = await make().run();
    assert.deepEqual(second.counts, { marked: 3, done: 3, noCode: 0, inProgress: 0, errors: 0 });
    assert.deepEqual(order(5003).sgtin, [code(C, 'S3')]);
    assert.equal(mock.supplies.length, 1, 'та же поставка');
    assert.deepEqual(mock.supplies[0].orders, [5001, 5002, 5003]);
  });

  test('два задания на один товар получают разные коды; один код дважды не используется', async (t) => {
    const orders = [
      { id: 5001, article: 'DM-0338', warehouseId: WH, skus: [A], requiredMeta: ['sgtin'] },
      { id: 5004, article: 'DM-0338', warehouseId: WH, skus: [A], requiredMeta: ['sgtin'] },
      { id: 5005, article: 'DM-0338', warehouseId: WH, skus: [A], requiredMeta: ['sgtin'] },
    ];
    const { make, order } = await setup(t, { orders, codes: [code(A, 'S1'), code(A, 'S2')] });
    const result = await make().run();
    assert.deepEqual(result.counts, { marked: 3, done: 2, noCode: 1, inProgress: 0, errors: 0 });
    assert.deepEqual([order(5001).sgtin, order(5004).sgtin, order(5005).sgtin], [[code(A, 'S1')], [code(A, 'S2')], null]);
  });

  test('шаг «приложить код» упал: задание остаётся в поставке, следующий проход прикладывает ТОТ ЖЕ код', async (t) => {
    const { mock, make, state, putCodes, order } = await setup(t);
    mock.fail({ method: 'PUT', path: '/5001/meta/sgtin', times: 99, action: { status: 503 } });
    const first = await make().run();
    assert.equal(first.counts.errors, 1);
    assert.equal(state.load().marking.orders[5001].step, 'in_supply');
    assert.equal(state.load().marking.orders[5001].code, code(A, 'S1'));
    assert.equal(order(5001).sgtin, null);

    mock.clearFaults();
    putCodes([code(A, 'NEW'), code(A, 'S1'), code(B, 'S2'), code(C, 'S3')]); // в файле появился другой подходящий код
    const second = await make().run();
    assert.equal(second.counts.done, 3);
    assert.deepEqual(order(5001).sgtin, [code(A, 'S1')], 'приложен прежний код, а не новый');
    assert.equal(mock.requests('PATCH').filter((e) => JSON.stringify(e.body).includes('5001')).length, 1, 'в поставку второй раз не добавляли');
  });

  test('шаг «добавить в поставку» упал: код уже записан за заданием, следующий проход продолжает с него', async (t) => {
    const { mock, make, state, order } = await setup(t);
    mock.fail({ method: 'PATCH', times: 99, action: { status: 503 } });
    const first = await make().run();
    assert.equal(mock.supplies.length, 1);
    assert.equal(state.load().marking.orders[5001].step, 'assigned');
    assert.equal(state.load().marking.orders[5001].code, code(A, 'S1'));
    assert.equal(first.counts.done, 0);

    mock.clearFaults();
    const second = await make().run();
    assert.equal(second.counts.done, 3);
    assert.equal(mock.supplies.length, 1, 'вторая поставка не создана');
    assert.deepEqual(order(5001).sgtin, [code(A, 'S1')]);
  });

  test('сервис упал сразу после создания поставки: id уже в состоянии, вторая не создаётся', async (t) => {
    const { mock, make, state } = await setup(t);
    mock.fail({ method: 'PATCH', times: 99, action: 'drop' });
    await make().run();
    const supplyId = state.load().marking.supplyId;
    assert.equal(supplyId, mock.supplies[0].id);
    mock.clearFaults();
    await make().run();
    assert.equal(mock.supplies.length, 1);
  });

  test('сухой прогон: показывает, что сделал бы, ничего не пишет ни в WB, ни в состояние', async (t) => {
    const { mock, make, state, writes } = await setup(t, { codes: [code(A, 'S1'), code(B, 'S2')] });
    const result = await make().run({ mode: 'dry-run' });
    assert.deepEqual(result.orders.map((o) => [o.id, o.status]), [[5001, 'planned'], [5002, 'planned'], [5003, 'no_code']]);
    assert.equal(writes().length, 0);
    assert.equal(mock.supplies.length, 0);
    assert.equal(state.load().marking ?? null, null);
  });

  test('файла кодов нет: задания не трогаем, все «нет кода маркировки»', async (t) => {
    const { mock, make } = await setup(t, { codes: null });
    const result = await make().run();
    assert.deepEqual(result.counts, { marked: 3, done: 0, noCode: 3, inProgress: 0, errors: 0 });
    assert.equal(mock.supplies.length, 0, 'поставка не создаётся, пока в неё нечего класть');
  });
});
