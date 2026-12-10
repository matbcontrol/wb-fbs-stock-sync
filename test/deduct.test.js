// Вычет сборочных заданий, созданных после выгрузки: на WB ставим «файл минус такие задания».
// Проход целиком на своём моке WB. Время подставное: «сейчас» 06.12.2026 12:00 UTC, файл выгружен в 11:55:00.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FAKE_TOKEN } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';
import { buildConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { countReserved } from '../src/orders.js';
import { renderPage } from '../src/page.js';
import { buildStatusModel } from '../src/status.js';
import { formatSummary } from '../src/summary.js';
import { createState } from '../src/state.js';
import { createSync } from '../src/sync.js';
import { createWbClient } from '../src/wbClient.js';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const MIN = 60_000;
const WH = 1;
const OTHER_WH = 2;
const VARIANTS = ['observed', 'docs'];

/** Шесть карточек A-1 … A-6 по одному размеру, с баркодами 2000000000011 … 2000000000066 и остатком 10 на WB. */
const sizes = [1, 2, 3, 4, 5, 6].map((n) => ({ chrtId: n, nmId: 100 + n, vendorCode: `A-${n}`, techSize: 'M', skus: [`20000000000${n}${n}`] }));
const csvOf = (amounts) => `баркод;остаток\r\n${sizes.map((s, i) => `${s.skus[0]};${amounts[i]}`).join('\r\n')}\r\n`;
/** Задание на размер n, создано в 06.12.2026 в указанное время UTC ('11:56:00'). */
const order = (id, chrtId, time, extra = {}) => ({ id, warehouseId: WH, chrtId, skus: [sizes[chrtId - 1]?.skus[0] ?? 'нет такого'], createdAt: `2026-12-06T${time}Z`, ...extra });

async function setup(t, { variant = 'observed', csv, orders = [], settings = {}, wbStocks = sizes.map((s) => [s.chrtId, 10]) } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-deduct-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'exchange', 'stocks.csv');
  mkdirSync(path.dirname(file));
  const putFile = (content, ageMs = 5 * MIN) => {
    writeFileSync(file, content);
    const mtime = new Date(NOW - ageMs);
    utimesSync(file, mtime, mtime);
  };
  putFile(csv);

  const mock = await startMockWb({
    variant,
    token: FAKE_TOKEN,
    sizes,
    warehouses: [{ id: WH, name: 'Основной' }, { id: OTHER_WH, name: 'Другой' }],
    stocks: { [WH]: Object.fromEntries(wbStocks) },
    orders,
  });
  t.after(() => mock.close());
  const config = buildConfig({
    WB_TOKEN: FAKE_TOKEN,
    WB_CONTENT_API: mock.url,
    WB_MARKETPLACE_API: mock.url,
    WB_WAREHOUSE_ID: String(WH),
    STOCKS_FILE: file,
    STATE_DIR: path.join(dir, 'state'),
    LOG_DIR: path.join(dir, 'logs'),
    FILE_SETTLE_MS: '0',
    OTHER_WAREHOUSES_CHECK_SEC: '0',
    ORDERS_EXPORT_LAG_MIN: '0', // порог ровно по времени файла; запас по умолчанию проверяется отдельным тестом
    WB_RETRY_ATTEMPTS: '2',
    WB_RETRY_BASE_MS: '1',
    WB_RETRY_MAX_MS: '5',
    ...settings,
  });
  const logger = createLogger({ secrets: [FAKE_TOKEN] });
  const changeLog = createLogger({ dir: config.logDir, fileName: 'changes.log' });
  const client = createWbClient({
    token: config.token,
    contentUrl: config.contentUrl,
    marketplaceUrl: config.marketplaceUrl,
    timeoutMs: 3000,
    retry: { attempts: config.retryAttempts, baseMs: config.retryBaseMs, maxMs: config.retryMaxMs },
    intervals: { marketplaceMs: 0, contentMs: 0 },
    logger,
  });
  const state = createState(config.stateDir);
  const sync = createSync({ config, client, logger, changeLog, state, now: () => NOW });
  /** Страница состояния после прохода, как её собирает сервис. */
  const pageOf = (result, extra = []) => {
    const holder = { lastResult: result, crash: null, startedAt: new Date(NOW).toISOString(), passRunning: false, passesRun: 1, skippedTicks: 0 };
    return renderPage(buildStatusModel({ config, holder, saved: state.load(), fileStat: null, now: NOW, extra }));
  };
  const changeLogLines = () => (existsSync(changeLog.file) ? readFileSync(changeLog.file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l)) : []);
  return { mock, sync, state, pageOf, putFile, changeLogLines, puts: () => mock.requests('PUT'), stocks: () => sizes.map((s) => mock.stock(WH, s.chrtId)) };
}

// Файл выгружен в 11:55:00. Разные задания: до выгрузки, после, отменённое, чужого склада, без chrtId, неизвестный размер.
const mixedOrders = [
  order(101, 1, '11:50:00'), // до выгрузки: в файле уже учтено
  order(109, 1, '11:58:00', { supplierStatus: 'complete', wbStatus: 'sold' }), // после выгрузки, уже отгружено: товар ушёл
  order(102, 2, '11:56:00'),
  order(103, 2, '11:57:00', { supplierStatus: 'confirm' }),
  order(104, 3, '11:58:00', { supplierStatus: 'cancel', wbStatus: 'canceled_by_client' }), // отменено: товар на складе
  order(105, 4, '11:58:00', { warehouseId: OTHER_WH }), // другой склад
  { id: 106, warehouseId: WH, skus: [sizes[4].skus[0]], createdAt: '2026-12-06T11:59:00Z' }, // без chrtId: размер по баркоду
  order(107, 6, '11:55:00'), // ровно в момент выгрузки: считаем
  { id: 108, warehouseId: WH, chrtId: 999, skus: ['2999999999999'], createdAt: '2026-12-06T11:59:30Z' }, // размера нет в карточках
];

describe('вычет заданий, созданных после выгрузки', () => {
  for (const variant of VARIANTS) {
    test(`мок «${variant}»: на WB уходит «файл минус задания после выгрузки»; отменённые, старые и чужого склада не считаются`, async (t) => {
      const { mock, sync, puts, stocks, changeLogLines } = await setup(t, { variant, csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });

      const first = await sync.runPass();
      assert.equal(first.status, 'ok', first.message);
      // A-1: 5 − 1; A-2: 12 − 2 = 10 (как на WB, менять нечего); A-3 и A-4 без вычета; A-5: 10 − 1 (по баркоду); A-6: 10 − 1
      assert.deepEqual(stocks(), [4, 10, 10, 10, 9, 9]);
      assert.deepEqual(puts()[0].body.stocks, [{ chrtId: 1, amount: 4 }, { chrtId: 5, amount: 9 }, { chrtId: 6, amount: 9 }]);
      assert.deepEqual(first.orders, { enabled: true, since: '2026-12-06T11:55:00.000Z', counted: 5, sizes: 4, cancelled: 1, unmatched: 1, notInFile: 0 });
      assert.deepEqual(
        first.report.deducted.map((d) => [d.vendorCode, d.fileAmount, d.reserved, d.target, d.wbAmount]),
        [['A-1', 5, 1, 4, 10], ['A-2', 12, 2, 10, 10], ['A-5', 10, 1, 9, 10], ['A-6', 10, 1, 9, 10]],
      );
      assert.deepEqual(first.changes.map((c) => [c.vendorCode, c.from, c.fileAmount, c.reserved, c.to]), [['A-1', 10, 5, 1, 4], ['A-5', 10, 10, 1, 9], ['A-6', 10, 10, 1, 9]]);
      // журнал изменений: в файле X, заданий после выгрузки Y, поставили Z
      assert.deepEqual(changeLogLines().map((l) => [l.vendorCode, l.was, l.file, l.orders, l.set, l.actual, l.result]), [
        ['A-1', 10, 5, 1, 4, 4, 'confirmed'],
        ['A-5', 10, 10, 1, 9, 9, 'confirmed'],
        ['A-6', 10, 10, 1, 9, 9, 'confirmed'],
      ]);
      // задания читались с отбором по времени выгрузки, статусы только у заданий после выгрузки
      assert.equal(mock.requests('GET', '/api/v3/orders?')[0].path, `/api/v3/orders?limit=1000&next=0&dateFrom=${(NOW - 5 * MIN) / 1000}`);
      assert.deepEqual(mock.requests('POST', '/api/v3/orders/status')[0].body.orders.sort(), [102, 103, 104, 105, 106, 107, 108, 109]);

      // Тот же файл, те же задания: отправлять нечего
      const second = await sync.runPass();
      assert.equal(second.status, 'ok', second.message);
      assert.match(second.message, /остатки на WB уже равны файлу за вычетом заданий после выгрузки/);
      assert.equal(puts().length, 1);

      // Пришло новое задание на A-3: WB сам уменьшил остаток, наш расчёт даёт то же число
      mock.addOrder(order(110, 3, '11:59:40'));
      assert.equal(mock.stock(WH, 3), 9);
      const third = await sync.runPass();
      assert.equal(third.status, 'ok', third.message);
      assert.equal(puts().length, 1, 'ничего не отправлено');
      assert.deepEqual(third.report.deducted.find((d) => d.vendorCode === 'A-3'), { chrtId: 3, vendorCode: 'A-3', techSize: 'M', fileAmount: 10, reserved: 1, target: 9, wbAmount: 9 });
    });

    test(`мок «${variant}»: задание отменили, расчёт вырос, но тот же файл остаток обратно не поднимает`, async (t) => {
      const { mock, sync, puts, stocks } = await setup(t, { variant, csv: csvOf([5, 12, 10, 10, 10, 10]), orders: [order(102, 2, '11:56:00'), order(103, 2, '11:57:00')] });
      assert.equal((await sync.runPass()).status, 'ok');
      assert.deepEqual(stocks(), [5, 10, 10, 10, 10, 10]);

      mock.setOrderStatus(102, 'cancel', 'canceled_by_client');
      const second = await sync.runPass();
      assert.equal(second.status, 'ok', second.message);
      assert.equal(puts().length, 1, 'поднимать остаток тем же файлом нельзя');
      assert.deepEqual(second.report.notRaised, [{ chrtId: 2, vendorCode: 'A-2', techSize: 'M', wbAmount: 10, fileAmount: 12, reserved: 1, target: 11 }]);
      assert.equal(mock.stock(WH, 2), 10);
    });
  }

  test('заданий больше, чем товара в файле: остаток ноль, а не отрицательный', async (t) => {
    const { sync, stocks } = await setup(t, { csv: csvOf([1, 10, 10, 10, 10, 10]), orders: [order(201, 1, '11:56:00'), order(202, 1, '11:57:00'), order(203, 1, '11:58:00')] });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.equal(stocks()[0], 0);
    assert.deepEqual(result.report.deducted.map((d) => [d.fileAmount, d.reserved, d.target]), [[1, 3, 0]]);
  });

  test('сухой прогон показывает план с вычетом и ничего не пишет', async (t) => {
    const { sync, puts } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
    const dry = await sync.runPass({ mode: 'dry-run' });
    assert.equal(dry.status, 'dry_run');
    assert.deepEqual(dry.changes.map((c) => [c.vendorCode, c.fileAmount, c.reserved, c.to]), [['A-1', 5, 1, 4], ['A-5', 10, 1, 9], ['A-6', 10, 1, 9]]);
    assert.equal(puts().length, 0);
  });

  test('ORDERS_DEDUCT=off: задания не читаются, на WB уходит число из файла', async (t) => {
    const { mock, sync, stocks } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders, settings: { ORDERS_DEDUCT: 'off' } });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.deepEqual(stocks(), [5, 12, 10, 10, 10, 10]);
    assert.deepEqual(result.orders, { enabled: false });
    assert.equal(mock.journal.filter((e) => e.path.startsWith('/api/v3/orders')).length, 0);
  });

  test('запас по умолчанию 5 минут: задание, созданное за 3 секунды до времени файла, вычитается (случай из практики)', async (t) => {
    const orders = [order(401, 1, '11:54:57'), order(402, 2, '11:50:00'), order(403, 3, '11:49:59')];
    const { sync, stocks } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders, settings: { ORDERS_EXPORT_LAG_MIN: undefined } });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.equal(result.orders.since, '2026-12-06T11:50:00.000Z');
    // A-1: за 3 секунды до файла; A-2: ровно на границе запаса; A-3: на секунду раньше границы, не считается
    assert.deepEqual(stocks().slice(0, 3), [4, 11, 10]);
  });

  test('ORDERS_EXPORT_LAG_MIN: задания за столько минут до времени файла тоже вычитаются', async (t) => {
    const { sync, stocks } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders, settings: { ORDERS_EXPORT_LAG_MIN: '10' } });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.equal(result.orders.since, '2026-12-06T11:45:00.000Z');
    assert.equal(stocks()[0], 3, 'A-1: 5 минус задание в 11:50 и задание в 11:58');
  });

  test('задание на размер, которого нет в файле, остаток этого размера не трогает', async (t) => {
    const csv = `баркод;остаток\r\n${sizes.slice(0, 5).map((s) => `${s.skus[0]};10`).join('\r\n')}\r\n`;
    const { sync, stocks, puts } = await setup(t, { csv, orders: [order(301, 6, '11:56:00')] });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.equal(result.orders.notInFile, 1);
    assert.equal(puts().length, 0);
    assert.deepEqual(stocks(), [10, 10, 10, 10, 10, 10]);
  });

  describe('задания прочитать не удалось: остатки не пишем', () => {
    const cases = [
      ['общий список отвечает 500', { method: 'GET', path: '/api/v3/orders?' }],
      ['список новых отвечает 500', { method: 'GET', path: '/api/v3/orders/new' }],
      ['статусы отвечают 500', { method: 'POST', path: '/api/v3/orders/status' }],
    ];
    for (const variant of VARIANTS) {
      for (const [name, where] of cases) {
        test(`мок «${variant}»: ${name}`, async (t) => {
          const { mock, sync, puts, stocks } = await setup(t, { variant, csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
          mock.fail({ ...where, times: 99, action: { status: 500 } });
          const failed = await sync.runPass();
          assert.equal(failed.status, 'error');
          assert.match(failed.message, /не удалось прочитать сборочные задания: .*Без вычета заданий остатки не пишем: остатки на WB не тронуты/);
          assert.equal(puts().length, 0);
          assert.deepEqual(stocks(), [10, 10, 10, 10, 10, 10]);

          // WB ожил: следующий проход применяет файл с вычетом
          mock.clearFaults();
          const next = await sync.runPass();
          assert.equal(next.status, 'ok', next.message);
          assert.deepEqual(stocks(), [4, 10, 10, 10, 9, 9]);
        });
      }
    }

    test('список заданий без поля orders: тоже отказ, а не «заданий нет»', async (t) => {
      const { mock, sync, puts } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
      mock.fail({ method: 'GET', path: '/api/v3/orders?', times: 99, action: { status: 200, body: { message: 'ok' } } });
      assert.equal((await sync.runPass()).status, 'error');
      assert.equal(puts().length, 0);
    });
  });
});

describe('подсчёт заданий по размерам', () => {
  const make = (o) => ({ warehouseId: WH, chrtId: null, skus: [], createdAt: null, cancelled: false, ...o });

  test('размер берётся по chrtId, а если его нет или он неизвестен — по баркоду из skus', () => {
    const got = countReserved(
      [
        make({ id: 1, chrtId: 1 }),
        make({ id: 2, skus: [sizes[0].skus[0]] }),
        make({ id: 3, chrtId: 777, skus: [sizes[1].skus[0]] }),
        make({ id: 4, chrtId: 777, skus: ['нет'] }),
        make({ id: 5, chrtId: 3, cancelled: true }),
        make({ id: 6, chrtId: 4, warehouseId: OTHER_WH }),
      ],
      { warehouseId: WH, sizes },
    );
    assert.deepEqual([...got.byChrt], [[1, 2], [2, 1]]);
    assert.equal(got.counted, 3);
    assert.equal(got.cancelled, 1);
    assert.deepEqual(got.unmatched, [{ id: 4, chrtId: 777, skus: ['нет'] }]);
  });
});

describe('сводка и страница: в файле X, заданий после выгрузки Y, на WB должно быть Z', () => {
  const strip = (page) => page.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  test('сводка одного прохода называет число заданий и показывает размеры с вычетом', async (t) => {
    const { sync } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
    const dry = formatSummary(await sync.runPass({ mode: 'dry-run' }), { changesLimit: 20 });
    assert.match(dry, /Сборочных заданий после выгрузки \(с [^)]+\): 5, размеров с заданиями: 4; отменённых \(не считаем\): 1; заданий, не найденных в карточках: 1/);
    assert.match(dry, /A-1 M \(размер 1\): в файле 5, заданий после выгрузки 1, на WB должно быть 4, на WB до прохода 10/);
    assert.match(dry, /A-2 M \(размер 2\): в файле 12, заданий после выгрузки 2, на WB должно быть 10, на WB до прохода 10/);
    assert.match(dry, /A-1 M \(размер 1\): 10 → 4 \(в файле 5, заданий после выгрузки 1\)/);

    const applied = formatSummary(await sync.runPass());
    assert.match(applied, /A-5 M \(размер 5\): в файле 10, заданий после выгрузки 1, на WB должно быть 9/);
    assert.match(applied, /ГОТОВО: всё применено и подтверждено/);
  });

  test('длинный список размеров в сводке обрезается с пометкой', async (t) => {
    const { sync } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
    const text = formatSummary(await sync.runPass({ mode: 'dry-run' }), { deductedLimit: 1 });
    assert.match(text, /… и ещё 3: полный список на странице состояния и в журнале изменений/);
  });

  test('вычет выключен: сводка и страница говорят об этом прямо', async (t) => {
    const { sync, pageOf } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders, settings: { ORDERS_DEDUCT: 'off' } });
    const result = await sync.runPass();
    assert.match(formatSummary(result), /Вычет сборочных заданий выключен \(ORDERS_DEDUCT=off\)/);
    assert.match(strip(pageOf(result)), /Вычет сборочных заданий выключен \(ORDERS_DEDUCT=off\): на WB ставится число из файла/);
  });

  test('страница: таблица размеров с заданиями после выгрузки', async (t) => {
    const { sync, pageOf } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
    const page = strip(pageOf(await sync.runPass()));
    assert.match(page, /Сборочных заданий после выгрузки \(с [^)]+\): 5, размеров с заданиями: 4\. На WB ставится «файл минус задания»\. Отменённых \(не считаем\): 1\. Заданий, не найденных в карточках: 1\./);
    assert.match(page, /Задания после выгрузки: в файле, в заданиях, на WB должно быть 4/);
    assert.match(page, /Артикул Размер В файле Заданий после выгрузки На WB должно быть На WB до прохода A-1 M 5 1 4 10 A-2 M 12 2 10 10 A-5 M 10 1 9 10 A-6 M 10 1 9 10/);
  });

  test('страница: второй склад показывает свои задания после выгрузки', async (t) => {
    const { sync, state, pageOf } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
    const result = await sync.runPass();
    const page = strip(pageOf(result, [{ name: 'Северный', id: 2, result, saved: state.load() }]));
    assert.match(page, /Склад «Северный» \(2\)[\s\S]*Сборочных заданий после выгрузки[\s\S]*A-1 M 5 1 4 10[\s\S]*Последний проход/);
  });

  test('задания прочитать не удалось: причина видна на странице и в сводке', async (t) => {
    const { mock, sync, pageOf } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: mixedOrders });
    mock.fail({ method: 'GET', path: '/api/v3/orders?', times: 99, action: { status: 500 } });
    const failed = await sync.runPass();
    assert.match(formatSummary(failed), /ОШИБКА: не удалось прочитать сборочные задания/);
    assert.match(strip(pageOf(failed)), /не удалось прочитать сборочные задания: [^<]*Без вычета заданий остатки не пишем/);
  });

  test('«не поднимаем»: на странице видно расчёт с вычетом', async (t) => {
    const { mock, sync, pageOf } = await setup(t, { csv: csvOf([5, 12, 10, 10, 10, 10]), orders: [order(102, 2, '11:56:00'), order(103, 2, '11:57:00')] });
    await sync.runPass();
    mock.setOrderStatus(102, 'cancel', 'canceled_by_client');
    const page = strip(pageOf(await sync.runPass()));
    assert.match(page, /Артикул Размер На WB В файле Заданий после выгрузки По расчёту A-2 M 10 12 1 11/);
  });
});
