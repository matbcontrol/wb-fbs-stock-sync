// Проход целиком на своём моке WB (настоящий HTTP на 127.0.0.1). В сеть эти тесты не ходят.
// Время подставное: «сейчас» — 06.12.2026 12:00 UTC, время изменения файла выставляется относительно него.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FAKE_TOKEN, manifest, sampleCsv, sampleDataLines, sampleSizes, sampleWbStocks } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';
import { buildConfig } from '../src/config.js';
import { parseStocksCsv } from '../src/csv.js';
import { createLogger } from '../src/logger.js';
import { buildDesired } from '../src/rules.js';
import { createState } from '../src/state.js';
import { createSync } from '../src/sync.js';
import { createWbClient } from '../src/wbClient.js';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const MIN = 60_000;
const WH = 1;
const VARIANTS = ['observed', 'docs'];

// Ожидаемые числа по демо-данным считает генератор (scripts/make-demo-data.js)
const M = manifest.counts;
const ROWS = M.rows;
const HALF = Math.floor(ROWS / 2);
// Что должно стоять на WB после прохода по демо-выгрузке
const sampleDesired = buildDesired(parseStocksCsv(sampleCsv), sampleSizes).desired;
const sampleChanged = [...sampleDesired.values()].filter((d) => d.amount !== new Map(sampleWbStocks).get(d.chrtId));

/** Шесть карточек A-1 … A-6 по одному размеру, с баркодами 2000000000011 … 2000000000066 и остатком 10 на WB. */
const smallSizes = [1, 2, 3, 4, 5, 6].map((n) => ({ chrtId: n, nmId: 100 + n, vendorCode: `A-${n}`, techSize: 'M', skus: [`20000000000${n}${n}`] }));
const smallCsv = (amounts) => `баркод;остаток\r\n${smallSizes.map((s, i) => `${s.skus[0]};${amounts[i]}`).join('\r\n')}\r\n`;

async function setup(
  t,
  { variant = 'observed', sizes = smallSizes, wbStocks = sizes.map((s) => [s.chrtId, 10]), csv = null, fileAgeMs = 5 * MIN, settings = {}, mock: mockOpts = {}, sleep, sourceFs } = {},
) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'exchange', 'stocks.csv');
  mkdirSync(path.dirname(file));
  const clock = { t: NOW };

  /** Положить выгрузку в папку обмена, как будто она пришла ageMs назад. */
  const putFile = (content, ageMs = 5 * MIN) => {
    writeFileSync(file, content);
    const mtime = new Date(clock.t - ageMs);
    utimesSync(file, mtime, mtime);
  };
  if (csv !== null) putFile(csv, fileAgeMs);

  const mock = await startMockWb({ variant, token: FAKE_TOKEN, sizes, stocks: { [WH]: Object.fromEntries(wbStocks) }, ...mockOpts });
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
    WB_MARKETPLACE_INTERVAL_MS: '0',
    WB_CONTENT_INTERVAL_MS: '0',
    WB_RETRY_ATTEMPTS: '2',
    WB_RETRY_BASE_MS: '1',
    WB_RETRY_MAX_MS: '5',
    ...settings,
  });
  const logger = createLogger({ secrets: [FAKE_TOKEN] });
  const changeLog = createLogger({ dir: config.logDir, fileName: 'changes.log' });
  const state = createState(config.stateDir);
  const client = createWbClient({
    token: config.token,
    contentUrl: config.contentUrl,
    marketplaceUrl: config.marketplaceUrl,
    timeoutMs: 3000,
    retry: { attempts: config.retryAttempts, baseMs: config.retryBaseMs, maxMs: config.retryMaxMs },
    intervals: { marketplaceMs: 0, contentMs: 0 },
    batchSize: config.batchSize,
    logger,
  });
  const sync = createSync({ config, client, logger, changeLog, state, now: () => clock.t, sleep, sourceFs });
  const changeLogLines = () =>
    existsSync(changeLog.file) ? readFileSync(changeLog.file, 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l)) : [];
  return { mock, sync, state, config, clock, putFile, file, logger, changeLogLines, puts: () => mock.requests('PUT') };
}

const stocksOf = (mock, ids) => ids.map((id) => mock.stock(WH, id));

describe('проход по демо-данным', () => {
  for (const variant of VARIANTS) {
    test(`мок «${variant}»: первый проход меняет около трети размеров и всё подтверждает, второй ничего не шлёт`, async (t) => {
      const { mock, sync, state, puts } = await setup(t, { variant, sizes: sampleSizes, wbStocks: sampleWbStocks, csv: sampleCsv });

      const first = await sync.runPass();
      assert.equal(first.status, 'ok', first.message);
      assert.equal(first.guard, null, 'предохранитель на примере не срабатывает');
      assert.equal(first.counts.sizesTotal, M.sizes);
      assert.equal(first.counts.desired, M.desired);
      assert.equal(first.counts.toChange, sampleChanged.length);
      assert.equal(sampleChanged.length, manifest.plan.toChange);
      assert.deepEqual(
        [first.counts.confirmed, first.counts.notConfirmed, first.counts.rejected, first.counts.unsent],
        [sampleChanged.length, 0, 0, 0],
      );
      assert.equal(puts().length, 1, 'вся разница ушла одним запросом');
      assert.equal(puts()[0].body.stocks.length, sampleChanged.length, 'отправлена только разница, а не весь файл');

      // На WB теперь ровно то, что в файле…
      for (const want of sampleDesired.values()) assert.equal(mock.stock(WH, want.chrtId), want.amount);
      // …а размеры вне файла и размеры с некорректными строками не тронуты
      const before = new Map(sampleWbStocks);
      for (const s of [...first.report.sizesNotInFile, ...first.report.skippedSizes]) {
        assert.equal(mock.stock(WH, s.chrtId), before.get(s.chrtId));
        assert.equal(s.wbAmount, before.get(s.chrtId));
      }
      assert.equal(first.report.sizesNotInFile.length, M.sizesNotInFile);
      assert.equal(first.report.skippedSizes.length, M.skippedSizes);
      assert.equal(first.report.unknownBarcodes.length, M.unknownBarcodes);
      assert.equal(first.report.issues.length, M.issues);
      assert.equal(first.report.summedSizes, M.summedSizes);
      assert.equal(state.load().lastApplied.rowCount, ROWS);

      const second = await sync.runPass();
      assert.equal(second.status, 'ok');
      assert.equal(second.message, 'изменений нет: остатки на WB уже совпадают с файлом');
      assert.equal(second.counts.toChange, 0);
      assert.equal(puts().length, 1, 'второй проход ничего не записал');
    });
  }

  test('решаем по файлу и по WB, а не по памяти: WB откатили к исходному — тот же файл уменьшает, но обратно не поднимает', async (t) => {
    const { mock, sync, state, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: sampleCsv });
    assert.equal((await sync.runPass()).counts.confirmed, sampleChanged.length);
    assert.ok(state.load().lastApplied, 'состояние от прошлого прохода есть');
    assert.equal(state.load().lastPass.status, 'ok');

    mock.resetStocks(WH, sampleWbStocks); // кто-то откатил остатки на WB, файл тот же
    const before = new Map(sampleWbStocks);
    const lowered = sampleChanged.filter((d) => d.amount < (before.get(d.chrtId) ?? 0)); // файл меньше WB
    const raised = sampleChanged.filter((d) => d.amount > (before.get(d.chrtId) ?? 0)); // файл больше WB
    assert.deepEqual([lowered.length, raised.length], [manifest.plan.lowered, manifest.plan.raised]);
    assert.ok(lowered.length > 50 && raised.length > 50);

    const again = await sync.runPass();
    assert.equal(again.status, 'ok', again.message);
    assert.equal(again.counts.toChange, lowered.length, 'уходят только уменьшения');
    assert.equal(again.counts.confirmed, lowered.length);
    assert.equal(again.report.notRaised.length, raised.length);
    for (const want of lowered) assert.equal(mock.stock(WH, want.chrtId), want.amount);
    for (const want of raised) assert.equal(mock.stock(WH, want.chrtId), before.get(want.chrtId) ?? 0, 'остаток не поднят');
    assert.equal(puts().length, 2);
    assert.ok(puts()[1].body.stocks.every((s) => s.amount < (before.get(s.chrtId) ?? 0)));
  });
});

describe('тот же файл остаток обратно не поднимает', () => {
  for (const variant of VARIANTS) {
    test(`мок «${variant}»: после продаж на WB тот же файл остаток не возвращает; новая выгрузка возвращает`, async (t) => {
      const { mock, sync, puts, putFile } = await setup(t, { variant, csv: smallCsv([5, 12, 10, 10, 10, 10]) });
      const first = await sync.runPass();
      assert.equal(first.status, 'ok', first.message);
      assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [5, 12, 10, 10, 10, 10]);

      // После выгрузки: A-1, A-2 и A-3 продали по штуке (WB сам уменьшил остаток), A-4 кто-то поднял до 15
      mock.resetStocks(WH, [[1, 4], [2, 11], [3, 9], [4, 15], [5, 10], [6, 10]]);
      const second = await sync.runPass();
      assert.equal(second.status, 'ok', second.message);
      assert.match(second.message, /у 3 размеров на WB меньше, чем в файле: файл тот же, обратно не поднимаем/);
      assert.deepEqual(puts()[1].body.stocks, [{ chrtId: 4, amount: 10 }], 'ушло только уменьшение');
      assert.deepEqual(stocksOf(mock, [1, 2, 3, 4]), [4, 11, 9, 10]);
      assert.deepEqual(second.report.notRaised.map((s) => [s.vendorCode, s.wbAmount, s.fileAmount]), [['A-1', 4, 5], ['A-2', 11, 12], ['A-3', 9, 10]]);

      // Третий проход с тем же файлом: отправлять нечего
      const third = await sync.runPass();
      assert.equal(third.status, 'ok');
      assert.equal(puts().length, 2);
      assert.equal(third.report.notRaised.length, 3);

      // Пришла новая выгрузка: в ней продажи уже учтены, ей верим целиком
      putFile(smallCsv([5, 12, 10, 10, 10, 9]));
      const fresh = await sync.runPass();
      assert.equal(fresh.status, 'ok', fresh.message);
      assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [5, 12, 10, 10, 10, 9]);
      assert.equal(fresh.report.notRaised.length, 0);
    });
  }

  test('размер, который по этому файлу до WB ещё не доехал, поднимается и вторым проходом', async (t) => {
    const { mock, sync } = await setup(t, { csv: smallCsv([5, 12, 10, 10, 10, 10]) });
    mock.fail({ method: 'PUT', times: 99, action: { status: 500 } });
    assert.equal((await sync.runPass()).status, 'error');
    assert.deepEqual(stocksOf(mock, [1, 2]), [10, 10]);
    mock.clearFaults();
    const second = await sync.runPass();
    assert.equal(second.status, 'ok', second.message);
    assert.deepEqual(stocksOf(mock, [1, 2]), [5, 12]);
  });

  test('сухой прогон показывает, сколько размеров не будет поднято, и ничего не запоминает', async (t) => {
    const { mock, sync, state, puts } = await setup(t, { csv: smallCsv([5, 12, 10, 10, 10, 10]) });
    await sync.runPass({ mode: 'dry-run' });
    assert.equal(state.load().settled ?? null, null);
    await sync.runPass();
    mock.resetStocks(WH, [[1, 4], [2, 12], [3, 10], [4, 10], [5, 10], [6, 10]]);
    const dry = await sync.runPass({ mode: 'dry-run' });
    assert.match(dry.message, /изменил бы 0 размеров.*у 1 размера на WB меньше, чем в файле/);
    assert.equal(puts().length, 1);
  });
});

describe('выгрузка с колонкой «склад»', () => {
  const csv3 =
    'баркод;склад;остаток\r\n' +
    '2000000000011;Основной;5\r\n2000000000011;Северный;40\r\n' +
    '2000000000022;Северный;41\r\n2000000000022;Основной;12\r\n' +
    '2000000000033;Основной;н/д\r\n2000000000044;;7\r\n2000000000055;Северный;0\r\n2000000000066;основной;0\r\n';

  test('разбор: берутся только строки своего склада, один баркод на двух складах — не дубль', () => {
    const parsed = parseStocksCsv(csv3, { warehouseName: 'Основной' });
    assert.equal(parsed.fileError, null);
    assert.equal(parsed.rowCount, 5, 'строки чужого склада в счёт не идут');
    assert.deepEqual([...parsed.barcodes].map(([b, v]) => [b, v.amount]), [['2000000000011', 5], ['2000000000022', 12], ['2000000000066', 0]]);
    assert.deepEqual(parsed.otherWarehouses, [{ name: 'Северный', rows: 3 }]);
    assert.deepEqual(parsed.issues.map((i) => i.type), ['invalid_value', 'bad_row']);
    assert.match(parsed.issues[1].message, /не указан склад/);
  });

  test('разбор: название склада не задано или в файле нет его строк — файл не принимается', () => {
    assert.match(parseStocksCsv(csv3).fileError, /настройка CSV_WAREHOUSE_NAME не задана/);
    assert.match(parseStocksCsv(csv3, { warehouseName: 'Тула' }).fileError, /нет строк склада «Тула».*«Северный» 3/);
    // прежний файл из двух колонок принимается как раньше, с настройкой и без
    assert.equal(parseStocksCsv('баркод;остаток\r\n2000000000011;5\r\n', { warehouseName: 'Основной' }).barcodes.get('2000000000011').amount, 5);
  });

  for (const variant of VARIANTS) {
    test(`мок «${variant}»: на склад уходят только строки своего склада`, async (t) => {
      const csv =
        'баркод;склад;остаток\r\n' +
        '2000000000011;Основной;5\r\n2000000000011;Северный;40\r\n2000000000022;Северный;41\r\n2000000000022;Основной;12\r\n' +
        '2000000000033;Основной;10\r\n2000000000044;Основной;10\r\n2000000000055;Основной;10\r\n2000000000055;Северный;0\r\n2000000000066;основной;0\r\n';
      const { mock, sync, puts } = await setup(t, { variant, csv, settings: { CSV_WAREHOUSE_NAME: 'Основной' } });
      const result = await sync.runPass();
      assert.equal(result.status, 'ok', result.message);
      assert.deepEqual(puts().map((p) => p.path), [`/api/v3/stocks/${WH}`]);
      assert.deepEqual(puts()[0].body.stocks, [{ chrtId: 1, amount: 5 }, { chrtId: 2, amount: 12 }, { chrtId: 6, amount: 0 }]);
      assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [5, 12, 10, 10, 10, 0], 'остатки чужого склада (40, 41, 0) никуда не попали');
      assert.deepEqual(result.file.otherWarehouseRows, [{ name: 'Северный', rows: 3 }]);
    });
  }

  test('без настройки CSV_WAREHOUSE_NAME файл с колонкой «склад» не применяется', async (t) => {
    const { sync, puts } = await setup(t, { csv: csv3 });
    const result = await sync.runPass();
    assert.equal(result.status, 'file_error');
    assert.equal(puts().length, 0);
  });
});

describe('сверка и итог по каждому размеру', () => {
  test('размер, которого нет в ответе WB, считается нулём — и до записи, и на сверке после неё', async (t) => {
    // На WB: у A-1 записи об остатке нет вовсе, у A-2 остаток 7, у A-3 остаток 5, у A-4 записи нет.
    // Мок, как настоящий WB, не отдаёт в чтении размеры с нулём.
    const { mock, sync, puts } = await setup(t, {
      sizes: smallSizes.slice(0, 4),
      wbStocks: [[2, 7], [3, 5]],
      csv: `баркод;остаток\r\n2000000000011;0\r\n2000000000022;0\r\n2000000000033;5\r\n2000000000044;3\r\n`,
      mock: { omitZeroStocks: true },
    });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    // A-1: нет записи и в файле 0 — менять нечего. A-3 совпадает. Уходят только A-2 (7 → 0) и A-4 (0 → 3).
    assert.deepEqual(puts()[0].body.stocks, [{ chrtId: 2, amount: 0 }, { chrtId: 4, amount: 3 }]);
    assert.deepEqual(result.changes.map((c) => [c.chrtId, c.from, c.to, c.result, c.actual]), [
      [2, 7, 0, 'confirmed', 0], // после записи WB не вернул этот размер: это ноль, значит подтверждено
      [4, 0, 3, 'confirmed', 3],
    ]);
    assert.equal(mock.stock(WH, 2), 0);
    assert.equal((await sync.runPass()).counts.toChange, 0);
  });

  test('четыре исхода в одном проходе: подтверждено, отклонено WB, не подтверждено, не отправлено; хвост уходит следующим проходом', async (t) => {
    const { mock, sync, state, puts, changeLogLines } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), settings: { WB_BATCH_SIZE: '2' } });
    // Пачка 1 (A-1, A-2): WB отклоняет A-2 по 409, A-1 досылается и применяется.
    mock.fail({ method: 'PUT', action: ({ body }) => ({ status: 409, body: [{ data: [{ sku: '', chrtId: body.stocks[1].chrtId, amount: 22 }], code: 'SubjectRestriction', message: 'Subject restriction' }] }) });
    // Пачка 2 (A-3, A-4): WB отвечает 204, но остаток не меняет.
    mock.fail({ method: 'PUT', skip: 1, action: { status: 204, body: '' } });
    // Пачка 3 (A-5, A-6): WB лежит, попытки кончаются.
    mock.fail({ method: 'PUT', skip: 1, times: 99, action: { status: 503 } });

    const result = await sync.runPass();
    assert.equal(result.status, 'error');
    assert.equal(result.error.kind, 'exhausted');
    assert.deepEqual(result.changes.map((c) => [c.vendorCode, c.from, c.to, c.result, c.actual]), [
      ['A-1', 10, 21, 'confirmed', 21],
      ['A-2', 10, 22, 'rejected', 10],
      ['A-3', 10, 23, 'not_confirmed', 10],
      ['A-4', 10, 24, 'not_confirmed', 10],
      ['A-5', 10, 25, 'unsent', 10],
      ['A-6', 10, 26, 'unsent', 10],
    ]);
    assert.deepEqual(result.counts, { sizesTotal: 6, desired: 6, unchanged: 0, toChange: 6, zeroed: 0, confirmed: 1, notConfirmed: 2, rejected: 1, unsent: 2 });
    assert.match(result.message, /проход остановлен: .*не получилось за 2 попыток.*подтверждено 1, не подтверждено 2, отклонено WB 1, не отправлено 2.*Следующий проход возьмёт свежий файл/);
    assert.match(result.changes[1].reason, /WB отклонил: SubjectRestriction/);
    assert.match(result.changes[2].reason, /остаток на WB 10, а не 23/);
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [21, 10, 10, 10, 10, 10]);
    assert.equal(state.load().lastApplied, null, 'файл не считается применённым');

    // Журнал изменений: по строке на размер, с «было», «стало», строками файла и исходом
    const journal = changeLogLines();
    assert.equal(journal.length, 6);
    assert.deepEqual(
      { vendorCode: journal[0].vendorCode, techSize: journal[0].techSize, chrtId: journal[0].chrtId, was: journal[0].was, set: journal[0].set, actual: journal[0].actual, result: journal[0].result, lines: journal[0].lines },
      { vendorCode: 'A-1', techSize: 'M', chrtId: 1, was: 10, set: 21, actual: 21, result: 'confirmed', lines: [2] },
    );
    assert.deepEqual(journal.map((j) => j.result), ['confirmed', 'rejected', 'not_confirmed', 'not_confirmed', 'unsent', 'unsent']);
    assert.ok(journal.every((j) => /^2026-12-06T12:00:00/.test(result.startedAt) && typeof j.ts === 'string'));

    // WB ожил. Ничего не помним — разница осталась, следующий проход отправляет её сам.
    mock.clearFaults();
    const next = await sync.runPass();
    assert.equal(next.status, 'ok', next.message);
    assert.deepEqual(next.changes.map((c) => [c.vendorCode, c.result]), [['A-2', 'confirmed'], ['A-3', 'confirmed'], ['A-4', 'confirmed'], ['A-5', 'confirmed'], ['A-6', 'confirmed']]);
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [21, 22, 23, 24, 25, 26]);
    assert.equal(changeLogLines().length, 11);
  });

  for (const variant of VARIANTS) {
    test(`мок «${variant}»: WB не принимает один размер — он «отклонён», остальные подтверждены, проход «применено не всё»`, async (t) => {
      const { mock, sync, state } = await setup(t, { variant, csv: smallCsv([21, 22, 23, 24, 25, 26]), mock: { rejectChrtIds: [3] } });
      const result = await sync.runPass();
      assert.equal(result.status, 'partial');
      assert.equal(result.message, 'применено не всё: подтверждено 5, не подтверждено 0, отклонено WB 1, не отправлено 0');
      assert.deepEqual(result.changes.filter((c) => c.result !== 'confirmed').map((c) => [c.vendorCode, c.result]), [['A-3', 'rejected']]);
      assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [21, 22, 10, 24, 25, 26]);
      assert.ok(state.load().lastApplied, 'файл применён: отказ по одному товару проход не останавливает');
    });
  }

  test('перечитать остатки после записи не удалось: отправленное считается неподтверждённым', async (t) => {
    const { mock, sync } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    mock.fail({ method: 'POST', path: '/api/v3/stocks/', skip: 1, times: 99, action: { status: 503 } }); // первое чтение проходит, сверка — нет
    const result = await sync.runPass();
    assert.equal(result.status, 'partial');
    assert.match(result.message, /остатки отправлены, но перечитать их не удалось/);
    assert.equal(result.counts.notConfirmed, 6);
    assert.ok(result.changes.every((c) => c.result === 'not_confirmed' && c.actual === null));
    mock.clearFaults();
    const next = await sync.runPass(); // на WB всё уже применено: менять нечего
    assert.equal(next.counts.toChange, 0);
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [21, 22, 23, 24, 25, 26]);
  });
});

describe('файл: нет, устарел, не того формата, ещё пишется', () => {
  test('файла нет: в WB не уходит ни одного запроса', async (t) => {
    const { mock, sync } = await setup(t, { csv: null });
    const result = await sync.runPass();
    assert.equal(result.status, 'file_missing');
    assert.equal(result.message, 'файла выгрузки нет: остатки на WB не тронуты');
    assert.equal(mock.journal.length, 0);
  });

  test('файл не обновлялся больше часа: остатки не тронуты, запросов нет; пришла свежая выгрузка — применяется', async (t) => {
    const { mock, sync, putFile, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), fileAgeMs: 61 * MIN });
    const stale = await sync.runPass();
    assert.equal(stale.status, 'stale');
    assert.equal(stale.message, 'файл выгрузки не обновлялся 61 мин (порог 60 мин): остатки на WB не тронуты');
    assert.equal(mock.journal.length, 0);
    assert.deepEqual(stocksOf(mock, [1, 2, 3]), [10, 10, 10]);

    putFile(smallCsv([21, 22, 23, 24, 25, 26]), 59 * MIN); // то же содержимое, но файл снова свежий
    const fresh = await sync.runPass();
    assert.equal(fresh.status, 'ok');
    assert.equal(puts().length, 1);
  });

  test('выгрузка двухдневной давности по правилу устаревания старая: без свежей выгрузки проход его не применяет', async (t) => {
    const { mock, sync } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: sampleCsv, fileAgeMs: 2 * 24 * 60 * MIN });
    const result = await sync.runPass();
    assert.equal(result.status, 'stale');
    assert.match(result.message, /не обновлялся 2880 мин \(порог 60 мин\)/);
    assert.equal(mock.journal.length, 0);
  });

  test('время изменения файла из будущего (сбитые часы): файл не считается вечно свежим, остатки не трогаем (находка ревью)', async (t) => {
    // Часы складского компьютера спешат на сутки. Выгрузка перестала приходить, а файл «свежий».
    const { mock, sync, clock, putFile } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), fileAgeMs: -24 * 60 * MIN, sleep: async () => {} });
    const first = await sync.runPass();
    assert.equal(first.status, 'file_clock', first.message);
    assert.equal(first.message, 'время изменения файла выгрузки на 1440 мин в будущем: часы складского компьютера или сервера сбиты. Остатки на WB не тронуты');
    assert.equal(mock.journal.length, 0);

    clock.t += 20 * 60 * MIN; // прошло 20 часов, новой выгрузки нет
    const later = await sync.runPass();
    assert.equal(later.status, 'file_clock', 'по-прежнему не «свежий»');
    assert.equal(mock.journal.length, 0);
    assert.deepEqual(stocksOf(mock, [1, 2, 3]), [10, 10, 10]);

    // Небольшое расхождение часов (две минуты) — не тревога: файл применяется
    putFile(smallCsv([21, 22, 23, 24, 25, 26]), -2 * MIN);
    const skew = await sync.runPass();
    assert.equal(skew.status, 'ok', skew.message);
  });

  test('STALE_ACTION=set1 (выключен по умолчанию): при старом файле всем размерам ставится 1', async (t) => {
    const { mock, sync } = await setup(t, {
      csv: smallCsv([21, 22, 23, 24, 25, 26]),
      fileAgeMs: 61 * MIN,
      wbStocks: [[1, 0], [2, 1], [3, 10], [4, 250], [5, 10], [6, 10]],
      settings: { STALE_ACTION: 'set1' },
    });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.equal(result.staleMode, 'set1');
    assert.match(result.message, /не обновлялся 61 мин.*STALE_ACTION=set1 всем размерам поставлен остаток 1/);
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [1, 1, 1, 1, 1, 1]); // в том числе там, где на складе ноль
  });

  test('STALE_ACTION=set1: файла нет — тоже всем 1', async (t) => {
    const { mock, sync } = await setup(t, { csv: null, settings: { STALE_ACTION: 'set1' } });
    assert.equal((await sync.runPass()).status, 'ok');
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [1, 1, 1, 1, 1, 1]);
  });

  test('файл не того формата (HTML, переставленные колонки): в WB ничего не уходит', async (t) => {
    const { mock, sync, putFile } = await setup(t, { csv: '<html><body>502 Bad Gateway</body></html>\r\n' });
    const html = await sync.runPass();
    assert.equal(html.status, 'file_error');
    assert.match(html.message, /файл не разобран: это похоже на HTML или XML.*остатки на WB не тронуты/);
    putFile(`остаток;баркод\r\n21;2000000000011\r\n`);
    assert.match((await sync.runPass()).message, /колонки переставлены/);
    assert.equal(mock.journal.length, 0);
  });

  test('файл ещё пишется: проход пропущен, запросов нет', async (t) => {
    const { mock, sync } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), fileAgeMs: 0, settings: { FILE_SETTLE_MS: '2000' }, sleep: async () => {} });
    const result = await sync.runPass();
    assert.equal(result.status, 'file_busy');
    assert.equal(result.message, 'файл выгрузки сейчас меняется: проход пропущен, остатки на WB не тронуты');
    assert.equal(mock.journal.length, 0);
  });

  test('складская программа держит файл открытым (EBUSY): проход пропущен, а не упал; освободила — следующий проход применяет', async (t) => {
    const { stat, readFile } = await import('node:fs/promises');
    let locked = true;
    const sourceFs = {
      stat,
      readFile: async (f) => {
        if (locked) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${f}'`), { code: 'EBUSY' });
        return readFile(f);
      },
    };
    const { mock, sync, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), sourceFs, sleep: async () => {} });
    const busy = await sync.runPass();
    assert.equal(busy.status, 'file_busy');
    assert.equal(busy.message, 'файл выгрузки занят другой программой (EBUSY): проход пропущен, остатки на WB не тронуты');
    assert.equal(mock.journal.length, 0);

    locked = false;
    const next = await sync.runPass();
    assert.equal(next.status, 'ok', next.message);
    assert.equal(puts().length, 1);
  });
});

describe('сухой прогон', () => {
  test('показывает, что отправил бы, и ничего не пишет: ни в WB, ни в состояние, ни в журнал изменений', async (t) => {
    const { mock, sync, state, puts, changeLogLines } = await setup(t, { csv: smallCsv([10, 22, 0, 10, 10, 10]) });
    const result = await sync.runPass({ mode: 'dry-run' });
    assert.equal(result.status, 'dry_run');
    assert.equal(result.message, 'сухой прогон: изменил бы 2 размера, на WB ничего не отправлено');
    assert.deepEqual(result.changes.map((c) => [c.vendorCode, c.from, c.to, c.result]), [['A-2', 10, 22, 'planned'], ['A-3', 10, 0, 'planned']]);
    assert.equal(puts().length, 0);
    assert.deepEqual(stocksOf(mock, [1, 2, 3]), [10, 10, 10]);
    assert.deepEqual(state.load(), { lastApplied: null, pending: null, confirmed: null, lastPass: null });
    assert.equal(changeLogLines().length, 0);
  });
});

describe('предохранитель в проходе', () => {
  const halfCsv = `баркод;остаток\r\n${sampleDataLines.slice(0, HALF).join('\r\n')}\r\n`;
  const thirdZeroCsv = `баркод;остаток\r\n${sampleDataLines.map((l, i) => (i % 3 === 0 ? `${l.split(';')[0]};0` : l)).join('\r\n')}\r\n`;

  test('пример, обрезанный наполовину: проход остановлен, в WB ничего не записано; с кодом файла — применяется', async (t) => {
    const { sync, state, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv });
    const blocked = await sync.runPass();
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.message, /сработал предохранитель: первый запуск: файл покрывает .* Остатки на WB не тронуты, нужен код подтверждения [0-9a-f]{8}$/);
    assert.equal(puts().length, 0);
    const pending = state.load().pending;
    assert.equal(pending.code, blocked.guard.code);
    assert.equal(pending.reasons.length, 1);

    // чужой код не подходит
    assert.equal((await sync.runPass({ confirmCode: '00000000' })).status, 'blocked');
    assert.equal(puts().length, 0);

    const confirmed = await sync.runPass({ confirmCode: blocked.guard.code });
    assert.equal(confirmed.status, 'ok', confirmed.message);
    assert.equal(confirmed.guard.confirmed, true);
    assert.equal(puts().length, 1);
    assert.equal(state.load().pending, null);
    assert.equal(state.load().lastApplied.rowCount, HALF);

    // тот же файл дальше идёт без подтверждения: строк столько же, сколько в прошлом применённом
    assert.equal((await sync.runPass()).status, 'ok');
  });

  test('после полного файла приходит обрезанный: стоп по числу строк', async (t) => {
    const { sync, putFile, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: sampleCsv });
    assert.equal((await sync.runPass()).status, 'ok');
    putFile(halfCsv);
    const blocked = await sync.runPass();
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.message, new RegExp(`в файле ${HALF} строк, а в прошлом применённом было ${ROWS} \\((49\\.9|50)%\\), порог 80%`));
    assert.equal(puts().length, 1, 'записал только первый проход');
  });

  test('пример, где треть остатков обнулена: стоп; подтверждение, записанное командой confirm, снимает его', async (t) => {
    const { mock, sync, state, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: thirdZeroCsv });
    const blocked = await sync.runPass();
    assert.equal(blocked.status, 'blocked');
    assert.match(blocked.message, /проход обнуляет \d+ из \d+ размеров с остатком \([34]\d[.\d]*%\), порог 10%/);
    assert.equal(puts().length, 0);

    // так подтверждение записывает команда «node src/main.js confirm КОД» для работающего сервиса
    state.update((s) => void (s.confirmed = { code: blocked.guard.code, at: new Date(NOW).toISOString() }));
    const applied = await sync.runPass();
    assert.equal(applied.status, 'ok', applied.message);
    assert.ok(applied.counts.zeroed > manifest.plan.withStock * 0.3);
    assert.equal(state.load().confirmed, null, 'подтверждение одноразовое');
    assert.equal([...mock.stocks(WH).values()].filter((v) => v === 0).length > M.sizes / 3, true);
  });

  test('сухой прогон тоже показывает стоп, но ожидание подтверждения не записывает', async (t) => {
    const { sync, state } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv });
    const result = await sync.runPass({ mode: 'dry-run' });
    assert.equal(result.status, 'blocked');
    assert.equal(state.load().pending, null);
  });
});

describe('ошибки WB до записи', () => {
  test('токен не принят (401): проход остановлен, записи нет', async (t) => {
    const { mock, sync, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    mock.fail({ times: 99, action: { status: 401 } });
    const result = await sync.runPass();
    assert.equal(result.status, 'error');
    assert.equal(result.error.kind, 'fatal');
    assert.match(result.message, /проход остановлен: WB не принял токен \(401\).*Остатки на WB этим проходом не менялись/);
    assert.equal(mock.journal.length, 1, 'одна попытка, без повторов');
    assert.equal(puts().length, 0);
  });

  test('карточки или остатки недоступны: проход остановлен, записи нет', async (t) => {
    const { mock, sync, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    mock.fail({ path: '/api/v3/stocks/', times: 99, action: { status: 503 } });
    const result = await sync.runPass();
    assert.equal(result.status, 'error');
    assert.equal(result.error.kind, 'exhausted');
    assert.equal(puts().length, 0);
    assert.deepEqual(stocksOf(mock, [1, 2, 3]), [10, 10, 10]);
  });
});

describe('«зелёный» итог не выдаётся, когда из файла или из WB пришло не то (находки ревью)', () => {
  const real = { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: sampleCsv };
  const csvOf = (lines) => `баркод;остаток\r\n${lines.join('\r\n')}\r\n`;

  for (const [name, make, reason] of [
    ['без заголовка, колонки переставлены', () => `${sampleDataLines.map((l) => l.split(';').reverse().join(';')).join('\r\n')}\r\n`, new RegExp(`из файла не получено ни одного остатка: строк в файле ${ROWS}`)],
    ['без заголовка, разделитель — запятая', () => `${sampleDataLines.join('\r\n').replaceAll(';', ',')}\r\n`, new RegExp(`из файла не получено ни одного остатка: строк в файле ${ROWS}`)],
    ['все остатки «н/д»', () => csvOf(sampleDataLines.map((l) => `${l.split(';')[0]};н/д`)), new RegExp(`из файла не получено ни одного остатка: строк в файле ${ROWS}`)],
  ]) {
    test(`не первый запуск, пришёл файл, из которого не взято ни одной строки (${name}): не «изменений нет», а ошибка файла`, async (t) => {
      const { sync, putFile, puts } = await setup(t, real);
      assert.equal((await sync.runPass()).status, 'ok'); // обычный файл применён, прошлый применённый есть
      putFile(make());
      const result = await sync.runPass();
      assert.equal(result.status, 'file_error', result.message);
      assert.match(result.message, reason);
      assert.match(result.message, /остатки на WB не тронуты/);
      assert.equal(puts().length, 1, 'записал только первый проход');
    });
  }

  test('половина строк файла стала некорректной: строк столько же, но пригодных вдвое меньше — стоп', async (t) => {
    const { sync, putFile, puts } = await setup(t, real);
    await sync.runPass();
    putFile(csvOf(sampleDataLines.map((l, i) => (i % 2 === 0 ? `${l.split(';')[0]};н/д` : l))));
    const result = await sync.runPass();
    assert.equal(result.status, 'blocked', result.message);
    assert.match(result.message, new RegExp(`из файла получены остатки для \\d+ размеров, а раньше для ${M.desired} \\([45]\\d[.\\d]*%\\), порог 80%`));
    assert.equal(puts().length, 1);
  });

  test('файл каждый раз на 15% короче прошлого: предохранитель сравнивает с наибольшим применённым и не сползает', async (t) => {
    const { sync, putFile, state } = await setup(t, real);
    await sync.runPass();
    const shorter = Math.ceil(ROWS * 0.85);
    const lengths = [shorter, Math.ceil(shorter * 0.85)]; // минус 15% и ещё минус 15%
    putFile(csvOf(sampleDataLines.slice(0, lengths[0])));
    const first = await sync.runPass();
    assert.equal(first.status, 'ok', 'минус 15% от полного файла — ещё в пределах порога');
    assert.equal(state.load().lastApplied.rowCount, ROWS, 'точка отсчёта — наибольший применённый файл, а не последний');

    putFile(csvOf(sampleDataLines.slice(0, lengths[1])));
    const second = await sync.runPass();
    assert.equal(second.status, 'blocked', second.message);
    assert.match(second.message, new RegExp(`в файле ${lengths[1]} строк, а в прошлом применённом было ${ROWS} \\(7\\d[.\\d]*%\\), порог 80%`));

    // человек подтвердил: файл действительно стал короче — точка отсчёта опускается
    const confirmed = await sync.runPass({ confirmCode: second.guard.code });
    assert.equal(confirmed.status, 'ok', confirmed.message);
    assert.equal(state.load().lastApplied.rowCount, lengths[1]);
  });

  test('карточки пришли не все (вторая страница пустая), не первый запуск: стоп, а когда WB ответил полностью — проход идёт сам', async (t) => {
    const { mock, sync, clock, putFile, puts } = await setup(t, real);
    await sync.runPass();
    clock.t += 11 * MIN; // таблица размеров в памяти устарела, карточки читаются заново
    putFile(sampleCsv);
    mock.fail({ path: '/content/v2/get/cards/list', skip: 1, action: { status: 200, body: { cards: [], cursor: { total: 0 } } } });
    const partial = await sync.runPass();
    assert.equal(partial.status, 'blocked', partial.message);
    assert.match(partial.message, new RegExp(`WB вернул карточки для \\d+ размеров, а в прошлый раз было ${M.sizes} \\(\\d+[.\\d]*%\\), порог 80%: список карточек мог прийти не весь`));
    assert.equal(puts().length, 1);

    const healed = await sync.runPass(); // неполная таблица в памяти не осталась
    assert.equal(healed.status, 'ok', healed.message);
    assert.equal(healed.counts.sizesTotal, M.sizes);
  });

  test('карточки пришли не все на первом запуске: большинства баркодов файла «нет в карточках» — стоп', async (t) => {
    const { mock, sync, puts } = await setup(t, real);
    mock.fail({ path: '/content/v2/get/cards/list', skip: 1, action: { status: 200, body: { cards: [], cursor: { total: 0 } } } });
    const result = await sync.runPass();
    assert.equal(result.status, 'blocked', result.message);
    assert.match(result.message, new RegExp(`\\d+ из ${M.distinctBarcodes} баркодов файла нет в карточках WB \\(\\d\\d[.\\d]*%\\), порог 20%`));
    assert.equal(puts().length, 0);
  });

  test('WB вернул пустой список остатков, хотя минуту назад остатки были: стоп, нули из файла не теряются', async (t) => {
    const { mock, sync, putFile, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    await sync.runPass();
    putFile(smallCsv([0, 0, 0, 24, 25, 26])); // три размера распроданы
    mock.fail({ method: 'POST', path: '/api/v3/stocks/', action: { status: 200, body: { stocks: [] } } });
    const result = await sync.runPass();
    // Раньше проход решал, что на WB везде ноль, не отправлял нули и сообщал «всё применено».
    assert.equal(result.status, 'blocked', result.message);
    assert.match(result.message, /WB вернул остаток больше нуля для 0 размеров, а после прошлого прохода их было 6/);
    assert.equal(puts().length, 1);
    assert.deepEqual(stocksOf(mock, [1, 2, 3]), [21, 22, 23]);

    const next = await sync.runPass(); // WB снова отвечает как положено: нули доходят
    assert.equal(next.status, 'ok', next.message);
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [0, 0, 0, 24, 25, 26]);
  });

  test('перечитывание после записи вернуло пустой список: обнуления не считаются подтверждёнными', async (t) => {
    const { mock, sync } = await setup(t, { csv: smallCsv([0, 0, 0, 10, 10, 10]) });
    mock.fail({ method: 'POST', path: '/api/v3/stocks/', skip: 1, action: { status: 200, body: { stocks: [] } } });
    // запись «не дошла»: WB ответил 204, остатки не изменил
    mock.fail({ method: 'PUT', action: { status: 204, body: '' } });
    const result = await sync.runPass();
    assert.deepEqual(stocksOf(mock, [1, 2, 3]), [10, 10, 10], 'на WB всё по-прежнему');
    assert.equal(result.status, 'partial', result.message);
    assert.deepEqual(result.changes.map((c) => c.result), ['not_confirmed', 'not_confirmed', 'not_confirmed']);
    assert.match(result.changes[0].reason, /в ответе WB нет размеров, у которых остаток точно есть/);
  });

  test('настоящий WB не возвращает размеры с нулём: при правдоподобном ответе обнуление подтверждается', async (t) => {
    const { sync } = await setup(t, { csv: smallCsv([0, 0, 0, 10, 10, 10]), mock: { omitZeroStocks: true } });
    const result = await sync.runPass();
    assert.equal(result.status, 'ok', result.message);
    assert.deepEqual(result.changes.map((c) => [c.to, c.result]), [[0, 'confirmed'], [0, 'confirmed'], [0, 'confirmed']]);
  });
});

describe('файл перепроверяется перед записью (находка ревью)', () => {
  test('файл заменили, пока проход читал WB: старое содержимое в WB не уходит, следующий проход берёт новый файл', async (t) => {
    const { mock, sync, putFile, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    // пока сервис читает остатки, складская программа кладёт новую выгрузку: всё распродано
    mock.fail({ method: 'POST', path: '/api/v3/stocks/', action: () => (putFile(smallCsv([0, 0, 0, 0, 0, 0])), { status: 200, body: { stocks: smallSizes.map((s) => ({ chrtId: s.chrtId, amount: 10 })) } }) });
    const aborted = await sync.runPass();
    assert.equal(aborted.status, 'file_changed', aborted.message);
    assert.equal(aborted.message, 'файл выгрузки изменился, пока шёл проход: проход прерван до записи, остатки на WB не тронуты. Следующий проход возьмёт текущий файл');
    assert.equal(puts().length, 0, 'остатки 21…26 из старого файла в WB не ушли');

    const next = await sync.runPass();
    assert.equal(next.status, 'ok', next.message);
    assert.deepEqual(stocksOf(mock, [1, 2, 3, 4, 5, 6]), [0, 0, 0, 0, 0, 0]);
  });

  test('файл успел устареть или пропасть, пока шёл проход: записи нет', async (t) => {
    const stale = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), fileAgeMs: 59 * MIN });
    stale.mock.fail({ method: 'POST', path: '/api/v3/stocks/', action: () => ((stale.clock.t += 5 * MIN), { status: 200, body: { stocks: [] } }) }); // чтение WB затянулось
    const late = await stale.sync.runPass();
    assert.equal(late.status, 'file_changed', late.message);
    assert.match(late.message, /файл выгрузки устарел, пока шёл проход/);
    assert.equal(stale.puts().length, 0);

    const gone = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    gone.mock.fail({ method: 'POST', path: '/api/v3/stocks/', action: () => (rmSync(gone.file), { status: 200, body: { stocks: [] } }) });
    const missing = await gone.sync.runPass();
    assert.equal(missing.status, 'file_changed', missing.message);
    assert.match(missing.message, /файл выгрузки пропал, пока шёл проход/);
    assert.equal(gone.puts().length, 0);
  });

  test('файл не менялся: перепроверка проходу не мешает', async (t) => {
    const { sync, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
    assert.equal((await sync.runPass()).status, 'ok');
    assert.equal(puts().length, 1);
  });
});

describe('WB ответил 200, но не тем (находки ревью)', () => {
  const CARDS = '/content/v2/get/cards/list';
  const STOCKS = '/api/v3/stocks/';
  const ok200 = (body) => ({ status: 200, body });

  for (const [name, body] of [
    ['пустой список карточек', { cards: [], cursor: { total: 0 } }],
    ['ответ без поля cards', {}],
    ['тело null', 'null'],
    ['список вместо объекта', '[]'],
  ]) {
    test(`карточки, ${name}: это ошибка, а не «изменений нет»; пустой список не остаётся в памяти`, async (t) => {
      const { mock, sync, state, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
      mock.fail({ path: CARDS, action: ok200(body) });
      const bad = await sync.runPass();
      assert.equal(bad.status, 'error', bad.message);
      assert.equal(bad.error.kind, 'protocol');
      assert.match(bad.message, /проход остановлен: .*карточ/);
      assert.equal(puts().length, 0);
      assert.equal(state.load().lastApplied, null, 'файл не считается применённым');

      // WB снова отвечает нормально: следующий же проход читает карточки заново и применяет файл
      const next = await sync.runPass();
      assert.equal(next.status, 'ok', next.message);
      assert.equal(next.counts.confirmed, 6);
    });
  }

  for (const [name, body] of [
    ['ответ без поля stocks', {}],
    ['тело null', 'null'],
    ['stocks не список', { stocks: 'нет' }],
  ]) {
    test(`чтение остатков, ${name}: это ошибка, а не «на WB везде ноль»`, async (t) => {
      const { mock, sync, puts } = await setup(t, { csv: smallCsv([0, 22, 23, 24, 25, 26]) });
      mock.fail({ method: 'POST', path: STOCKS, action: ok200(body) });
      const bad = await sync.runPass();
      assert.equal(bad.status, 'error', bad.message);
      assert.equal(bad.error.kind, 'protocol');
      assert.equal(puts().length, 0);
      assert.deepEqual(stocksOf(mock, [1, 2, 3]), [10, 10, 10]);
    });
  }

  test('перечитывание после записи вернуло не то: отправленное не считается подтверждённым', async (t) => {
    const { mock, sync } = await setup(t, { csv: smallCsv([0, 0, 0, 24, 25, 26]) });
    mock.fail({ method: 'POST', path: STOCKS, skip: 1, action: ok200({}) }); // первое чтение честное, сверка — без поля stocks
    const result = await sync.runPass();
    assert.equal(result.status, 'partial', result.message);
    assert.equal(result.counts.confirmed, 0);
    assert.equal(result.counts.notConfirmed, 6);
  });

  for (const [name, body] of [
    ['объект вместо списка', {}],
    ['тело null', 'null'],
    ['не JSON', '<html>oops</html>'],
  ]) {
    test(`список складов, ${name}: проверка других складов не удалась, но основной проход идёт и пишет остатки`, async (t) => {
      const { mock, sync, puts } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]) });
      mock.fail({ method: 'GET', path: '/api/v3/warehouses', times: 99, action: ok200(body) });
      const result = await sync.runPass();
      assert.equal(result.status, 'ok', result.message);
      assert.equal(result.counts.confirmed, 6);
      assert.equal(puts().length, 1);
      assert.match(result.otherWarehouses.error, /склад/);
    });
  }
});

describe('другие склады читаются по расписанию, а не при каждой смене файла (находка ревью)', () => {
  test('восемь проходов с меняющимся файлом за 10 минут: другие склады прочитаны один раз, предупреждение считается заново', async (t) => {
    const { mock, sync, clock, putFile } = await setup(t, {
      csv: smallCsv([0, 22, 23, 24, 25, 26]),
      mock: { warehouses: [{ id: WH, name: 'Основной склад' }, { id: 2, name: 'Склад Северный' }], stocks: { [WH]: Object.fromEntries(smallSizes.map((s) => [s.chrtId, 10])), 2: { 1: 5, 2: 7 } } },
    });
    const first = await sync.runPass();
    assert.deepEqual(first.otherWarehouses.items.map((i) => [i.vendorCode, i.amount]), [['A-1', 5]]);
    for (let n = 1; n <= 7; n++) {
      clock.t += 60_000;
      putFile(smallCsv([0, n % 2 === 0 ? 22 : 0, 23, 24, 25, 30 + n])); // файл каждый раз другой
      const result = await sync.runPass();
      assert.equal(result.status, 'ok', result.message);
      // предупреждение следует за файлом: A-2 то с нулём, то нет
      assert.deepEqual(result.otherWarehouses.items.map((i) => i.vendorCode), n % 2 === 0 ? ['A-1'] : ['A-1', 'A-2']);
    }
    assert.equal(mock.requests('GET', '/api/v3/warehouses').length, 1);
    assert.equal(mock.requests('POST', '/api/v3/stocks/2').length, 1);
    assert.equal(mock.requests('PUT', '/api/v3/stocks/2').length, 0, 'в другой склад записи нет');

    clock.t += 10 * 60_000; // срок вышел: читаем снова
    putFile(smallCsv([0, 22, 23, 24, 25, 26]));
    await sync.runPass();
    assert.equal(mock.requests('GET', '/api/v3/warehouses').length, 2);
  });
});

describe('таблица «баркод → размер»', () => {
  test('карточки перечитываются не каждый проход, а по истечении CARDS_TTL_SEC', async (t) => {
    const { mock, sync, clock, putFile } = await setup(t, { csv: smallCsv([21, 22, 23, 24, 25, 26]), settings: { CARDS_TTL_SEC: '600' } });
    const cards = () => mock.requests('POST', '/content/v2/get/cards/list').length;
    await sync.runPass();
    await sync.runPass();
    assert.equal(cards(), 1);
    clock.t += 11 * MIN;
    putFile(smallCsv([21, 22, 23, 24, 25, 26]));
    await sync.runPass();
    assert.equal(cards(), 2);
  });
});
