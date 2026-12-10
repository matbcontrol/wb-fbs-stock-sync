// Страница состояния: настоящий сервер на 127.0.0.1, проходы — на своём моке WB. В сеть тесты не ходят.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { FAKE_TOKEN, manifest, sampleCsv, sampleDataLines, sampleSizes, sampleWbStocks, sampleWbStocksSecond } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';
import { buildConfig } from '../src/config.js';
import { parseStocksCsv } from '../src/csv.js';
import { createLogger } from '../src/logger.js';
import { escapeHtml, renderPage } from '../src/page.js';
import { buildDesired } from '../src/rules.js';
import { createStatusServer } from '../src/server.js';
import { createState } from '../src/state.js';
import { buildStatusModel } from '../src/status.js';
import { createSync } from '../src/sync.js';
import { createWbClient } from '../src/wbClient.js';

const MAIN = 1;
const OTHER = 2;
const MIN = 60_000;
const secondStocks = sampleWbStocksSecond;
const M = manifest.counts;
const C = manifest.cases;

const smallSizes = [1, 2, 3, 4, 5, 6].map((n) => ({ chrtId: n, nmId: 100 + n, vendorCode: `A-${n}`, techSize: 'M', skus: [`20000000000${n}${n}`] }));
const smallCsv = (amounts) => `баркод;остаток\r\n${smallSizes.map((s, i) => `${s.skus[0]};${amounts[i]}`).join('\r\n')}\r\n`;

/** Сервис целиком, как в постоянном режиме, только проходы запускает тест. */
async function setup(t, { sizes = smallSizes, wbStocks = sizes.map((s) => [s.chrtId, 10]), otherStocks = [], csv = smallCsv([21, 22, 23, 24, 25, 26]), fileAgeMs = 5 * MIN, settings = {}, warehouses } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-page-'));
  const file = path.join(dir, 'exchange', 'stocks.csv');
  mkdirSync(path.dirname(file));
  const putFile = (content, ageMs = 5 * MIN) => {
    writeFileSync(file, content);
    const mtime = new Date(Date.now() - ageMs);
    utimesSync(file, mtime, mtime);
  };
  if (csv !== null) putFile(csv, fileAgeMs);

  const mock = await startMockWb({
    token: FAKE_TOKEN,
    sizes,
    warehouses: warehouses ?? [{ id: MAIN, name: 'Основной склад' }, { id: OTHER, name: 'Склад Северный' }],
    stocks: { [MAIN]: Object.fromEntries(wbStocks), [OTHER]: Object.fromEntries(otherStocks) },
  });
  const config = buildConfig({
    WB_TOKEN: FAKE_TOKEN,
    WB_CONTENT_API: mock.url,
    WB_MARKETPLACE_API: mock.url,
    WB_WAREHOUSE_ID: String(MAIN),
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
  const state = createState(config.stateDir);
  const client = createWbClient({
    token: config.token,
    contentUrl: config.contentUrl,
    marketplaceUrl: config.marketplaceUrl,
    timeoutMs: 3000,
    retry: { attempts: 2, baseMs: 1, maxMs: 5 },
    intervals: { marketplaceMs: 0, contentMs: 0 },
    batchSize: config.batchSize,
    logger,
  });
  const sync = createSync({ config, client, logger, changeLog: createLogger(), state });
  const holder = { lastResult: null, crash: null, startedAt: new Date().toISOString(), passRunning: false, passesRun: 0, skippedTicks: 0 };
  const confirmed = [];
  const fileStat = () => {
    try {
      const st = statSync(file);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return null;
    }
  };
  const server = createStatusServer({
    host: config.httpHost,
    port: 0,
    secrets: [config.token],
    logger,
    getModel: () => buildStatusModel({ config, holder, saved: state.load(), fileStat: fileStat(), now: Date.now() }),
    onConfirm: (code) => {
      confirmed.push(code);
      state.update((s) => void (s.confirmed = { code, at: new Date().toISOString() }));
    },
  });
  const { url, port } = await server.start();
  t.after(async () => {
    await server.stop();
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** Проход, как его запускает планировщик: итог кладётся в память для страницы. */
  const pass = async (opts) => {
    holder.lastResult = await sync.runPass(opts);
    holder.passesRun++;
    return holder.lastResult;
  };
  const page = async () => {
    const res = await fetch(url);
    return { status: res.status, headers: res.headers, html: await res.text() };
  };
  const api = async () => (await fetch(`${url}api/status`)).json();
  /** Запрос с произвольными заголовками (fetch не даёт подменить Host и Origin). */
  const raw = ({ method = 'GET', path: p = '/', headers = {}, body = '' }) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { 'Content-Length': Buffer.byteLength(body), ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on('error', reject);
      req.end(body);
    });
  const confirm = (code, headers = {}) => raw({ method: 'POST', path: '/confirm', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: `code=${encodeURIComponent(code)}` });
  return { mock, config, state, holder, url, port, pass, page, api, raw, confirm, confirmed, putFile, puts: () => mock.requests('PUT') };
}

const stateOf = (html) => /<div class="state (\w+)"><h1>([^<]*)<\/h1><p>([^<]*)<\/p>/.exec(html)?.slice(1) ?? null;

describe('страница: состояние одной фразой и цветом', () => {
  test('проходов ещё не было: страница открывается, в WB за ней никто не ходит', async (t) => {
    const { mock, page, api } = await setup(t);
    const { status, html } = await page();
    assert.equal(status, 200);
    assert.deepEqual(stateOf(html), ['idle', 'Проходов ещё не было', 'Сервис запущен, первый проход ещё не закончился.']);
    assert.match(html, /<h2>Последний проход<\/h2><p>Проходов ещё не было\.<\/p>/);
    assert.match(html, /<dt>Код файла<\/dt><dd>— \(ещё не прочитан\)<\/dd>/);
    assert.equal((await api()).state.key, 'none');
    assert.equal(mock.journal.length, 0);
  });

  test('всё применено: зелёное, счётчики прохода и сведения о файле', async (t) => {
    const { pass, page, api } = await setup(t);
    await pass();
    const { html } = await page();
    assert.deepEqual(stateOf(html), ['ok', 'Всё применено', 'всё применено и подтверждено: подтверждено 6, не подтверждено 0, отклонено WB 0, не отправлено 0']);
    assert.match(html, /<dt>Изменён<\/dt><dd>\d\d\.\d\d\.\d{4} \d\d:\d\d:\d\d<\/dd>/);
    assert.match(html, /<dt>Возраст<\/dt><dd>5 мин назад \(устаревает через 60 мин\)<\/dd>/);
    assert.match(html, /<dt>Код файла<\/dt><dd>[0-9a-f]{8}<\/dd>/);
    assert.match(html, /<dt>Строк<\/dt><dd>6<\/dd>/);
    assert.match(html, /<dt>Начат<\/dt><dd>\d\d\.\d\d\.\d{4} \d\d:\d\d:\d\d<\/dd>/);
    assert.match(html, /<dt>Длился<\/dt><dd>\d+\.\d с<\/dd>/);
    assert.match(html, /<dt>Нужно было изменить<\/dt><dd>6 \(обнулить: 0\)<\/dd>\s*<dt>Подтверждено<\/dt><dd>6<\/dd>\s*<dt>Не подтверждено<\/dt><dd>0<\/dd>\s*<dt>Отклонено WB<\/dt><dd>0<\/dd>\s*<dt>Не отправлено<\/dt><dd>0<\/dd>/);
    const model = await api();
    assert.equal(model.state.tone, 'ok');
    assert.equal(model.lastPass.counts.confirmed, 6);
    assert.equal(model.file.rows, 6);
  });

  test('файл устарел, файла нет, файл не разобран: красное, причина в подписи', async (t) => {
    const { pass, page, putFile } = await setup(t, { fileAgeMs: 61 * MIN });
    await pass();
    assert.deepEqual(stateOf((await page()).html).slice(0, 2), ['bad', 'Файл устарел']);
    assert.match((await page()).html, /файл выгрузки не обновлялся 61 мин \(порог 60 мин\): остатки на WB не тронуты/);

    putFile('<html><body>502</body></html>\r\n');
    await pass();
    const broken = stateOf((await page()).html);
    assert.deepEqual(broken.slice(0, 2), ['bad', 'Файл не разобран']);
    assert.match(broken[2], /это похоже на HTML или XML/);
  });

  test('файла нет', async (t) => {
    const { pass, page } = await setup(t, { csv: null });
    await pass();
    const { html } = await page();
    assert.deepEqual(stateOf(html), ['bad', 'Файла нет', 'файла выгрузки нет: остатки на WB не тронуты']);
    assert.match(html, /<dt>Состояние<\/dt><dd>файла нет<\/dd>/);
  });

  test('WB недоступен и WB отказал в доступе: красное; страница открывается, даже когда WB выключен совсем', async (t) => {
    const { mock, pass, page } = await setup(t);
    mock.fail({ times: 99, action: { status: 503 } });
    await pass();
    const down = stateOf((await page()).html);
    assert.deepEqual(down.slice(0, 2), ['bad', 'WB недоступен']);
    assert.match(down[2], /проход остановлен: .*не получилось за 2 попыток, последняя причина: WB ответил 503/);

    mock.clearFaults();
    mock.fail({ times: 99, action: { status: 401 } });
    await pass();
    assert.deepEqual(stateOf((await page()).html).slice(0, 2), ['bad', 'WB отказал в доступе']);

    await mock.close(); // WB выключен: адрес не отвечает
    await pass();
    const { status, html } = await page();
    assert.equal(status, 200);
    assert.deepEqual(stateOf(html).slice(0, 2), ['bad', 'WB недоступен']);
    assert.match(html, /сетевая ошибка/);
  });

  test('применено не всё: жёлтое, неподтверждённые и отклонённые WB размеры — отдельным списком', async (t) => {
    const { mock, pass, page } = await setup(t, { settings: { WB_BATCH_SIZE: '3' } });
    // первая пачка: WB отклоняет A-2; вторая: отвечает 204, но остаток не меняет
    mock.fail({ method: 'PUT', action: ({ body }) => ({ status: 409, body: [{ data: [{ chrtId: body.stocks[1].chrtId }], code: 'SubjectRestriction', message: 'Subject restriction' }] }) });
    mock.fail({ method: 'PUT', skip: 1, action: { status: 204, body: '' } });
    await pass();
    const { html } = await page();
    assert.deepEqual(stateOf(html), ['warn', 'Применено не всё', 'применено не всё: подтверждено 2, не подтверждено 3, отклонено WB 1, не отправлено 0']);
    assert.match(html, /<details open><summary>Не применено: не подтверждено, отклонено WB, не отправлено <span class="n">4<\/span>/);
    assert.match(html, /<tr><td>A-2<\/td><td>M<\/td><td>10<\/td><td>22<\/td><td>10<\/td><td>отклонено WB<\/td><td>WB отклонил: SubjectRestriction Subject restriction<\/td><\/tr>/);
    assert.match(html, /<tr><td>A-4<\/td><td>M<\/td><td>10<\/td><td>24<\/td><td>10<\/td><td>не подтверждено<\/td><td>WB принял запрос, но остаток на WB 10, а не 24<\/td><\/tr>/);
  });

  test('упавший проход виден на странице; после следующего удачного остаётся строка о падении', async (t) => {
    const { holder, pass, page, api } = await setup(t);
    // так планировщик записывает падение прохода (onError в main.js)
    holder.crash = { at: new Date().toISOString(), message: 'ENOSPC: no space left on device, write' };
    const { html } = await page();
    assert.deepEqual(stateOf(html), ['bad', 'Проход упал', 'ENOSPC: no space left on device, write']);
    assert.equal((await api()).state.key, 'crashed');

    await new Promise((resolve) => setTimeout(resolve, 5));
    await pass();
    const after = (await page()).html;
    assert.deepEqual(stateOf(after).slice(0, 2), ['ok', 'Всё применено']);
    assert.match(after, /Последнее падение прохода: \d\d\.\d\d\.\d{4} \d\d:\d\d:\d\d — ENOSPC: no space left on device, write/);
  });

  test('после перезапуска сервиса страница показывает сохранённый итог последнего прохода', async (t) => {
    const { holder, pass, page } = await setup(t);
    await pass();
    holder.lastResult = null; // новый процесс: в памяти пусто, на диске state.json
    const { html } = await page();
    assert.deepEqual(stateOf(html).slice(0, 2), ['ok', 'Всё применено']);
    assert.match(html, /<dt>Подтверждено<\/dt><dd>6<\/dd>/);
    assert.match(html, /Сервис перезапускался: списки ниже появятся после следующего прохода/);
  });
});

describe('страница при неожиданном содержимом state.json (находка ревью)', () => {
  for (const [name, saved] of [
    ['lastPass без счётчиков', { lastPass: { status: 'ok', message: 'x' } }],
    ['lastPass — строка', { lastPass: 'вчера всё было хорошо' }],
    ['lastPass — число', { lastPass: 42 }],
    ['lastPass со счётчиками не той формы', { lastPass: { status: 'ok', message: 'x', startedAt: 'не дата', durationMs: 'долго', counts: { confirmed: 'много' } } }],
    ['pending не той формы', { lastPass: { status: 'blocked', message: 'x', startedAt: new Date().toISOString(), durationMs: 1, counts: {} }, pending: 'да' }],
    ['pending без причин', { lastPass: { status: 'blocked', message: 'x', startedAt: new Date().toISOString(), durationMs: 1, counts: {} }, pending: { code: 12345678 } }],
    ['весь файл — массив', [1, 2, 3]],
  ]) {
    test(`${name}: страница открывается до первого прохода, а не отдаёт 500`, async (t) => {
      const { config, page, api, pass } = await setup(t);
      mkdirSync(config.stateDir, { recursive: true });
      writeFileSync(path.join(config.stateDir, 'state.json'), JSON.stringify(saved));
      const { status, html } = await page();
      assert.equal(status, 200, html);
      assert.match(html, /<div class="state \w+"><h1>[^<]+<.h1>/);
      assert.equal(typeof (await api()).state.key, 'string');
      // и первый же проход приводит всё в порядок
      await pass();
      assert.equal((await page()).status, 200);
    });
  }
});

describe('страница после прохода по демо-данным', () => {
  test('счётчики, списки с номерами строк и предупреждение про второй склад', async (t) => {
    const { mock, pass, page, api, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, otherStocks: secondStocks, csv: sampleCsv });
    const result = await pass();
    assert.equal(result.status, 'ok', result.message);
    const { html } = await page();
    assert.deepEqual(stateOf(html).slice(0, 2), ['ok', 'Всё применено']);
    const wbBefore = new Map(sampleWbStocks);
    const sizeOf = (chrtId) => sampleSizes.find((s) => s.chrtId === chrtId);
    assert.ok(html.includes(`<dt>Строк</dt><dd>${M.rows}</dd>`));
    assert.match(html, new RegExp(`<dt>Размеров в карточках WB</dt><dd>${M.sizes}</dd>\\s*<dt>Остаток из файла известен</dt><dd>${M.desired}</dd>`));
    assert.match(html, new RegExp(`<dt>Подтверждено</dt><dd>${result.counts.toChange}</dd>`));

    // замечания по строкам — с номерами строк
    assert.ok(html.includes(`Замечания по строкам файла <span class="n">${M.issues}</span>`));
    assert.ok(html.includes(`<li>строка ${C.notNumber.line}: баркод ${C.notNumber.barcode}, остаток «н/д» — не число; товар пропущен, остаток на WB не меняется</li>`));
    const dup = C.duplicateConflict;
    assert.ok(
      html.includes(`<li>строки ${dup.lines.join(', ')}: баркод ${dup.barcode} повторяется с разными остатками «${dup.values[0]}», «${dup.values[1]}»; взято меньшее: ${Math.min(...dup.values)}</li>`),
    );
    // баркоды без карточек
    assert.ok(html.includes(`Баркоды из файла, которых нет в карточках WB <span class="n">${M.unknownBarcodes}</span>`));
    assert.ok(html.includes(`<tr><td>${C.unknownBarcode.barcode}</td><td>${C.unknownBarcode.amount}</td><td>${C.unknownBarcode.line}</td></tr>`));
    // размеры вне файла и пропущенные
    assert.ok(html.includes(`Размеры WB, которых нет в файле <span class="n">${M.sizesNotInFile}</span>`));
    const outside = sizeOf(C.notInFileChrtIds[0]);
    assert.ok(html.includes(`<tr><td>${outside.vendorCode}</td><td>${outside.techSize}</td><td>${wbBefore.get(outside.chrtId)}</td></tr>`));
    assert.ok(html.includes(`Размеры, пропущенные из-за некорректных строк <span class="n">${M.skippedSizes}</span>`));
    assert.ok(
      html.includes(`<tr><td>${C.notNumber.vendorCode}</td><td>${C.notNumber.techSize}</td><td>баркод ${C.notNumber.barcode}: не число</td><td>${wbBefore.get(C.notNumber.chrtId)}</td></tr>`),
    );
    assert.match(html, /Не применено: не подтверждено, отклонено WB, не отправлено <span class="n">0<\/span>/);

    // Второй склад: считаем ожидаемое независимо — ноль по файлу и остаток на втором складе
    const desired = buildDesired(parseStocksCsv(sampleCsv), sampleSizes).desired;
    const there = new Map(secondStocks);
    const expected = [...desired.values()].filter((d) => d.amount === 0 && (there.get(d.chrtId) ?? 0) > 0);
    const units = expected.reduce((sum, d) => sum + there.get(d.chrtId), 0);
    assert.deepEqual({ sizes: expected.length, units }, manifest.otherWarehouse.zeroInFileStockOnSecond);
    assert.match(html, /<h2>Товар с нулём в файле продаётся с другого склада<\/h2>/);
    assert.ok(html.includes(`остаток есть: ${expected.length} размеров, ${units} шт. Сервис пишет только в склад ${MAIN} и другие склады не трогает.`), 'число размеров и штук');
    const one = expected[0];
    assert.ok(html.includes(`<tr><td>Склад Северный</td><td>${one.size.vendorCode}</td><td>${one.size.techSize}</td><td>${there.get(one.chrtId)}</td></tr>`));
    const model = await api();
    assert.equal(model.otherWarehouses.total, expected.length);
    assert.deepEqual(model.otherWarehouses.warehouses, [{ id: OTHER, name: 'Склад Северный' }]);

    // во второй склад сервис только читал: записи туда нет, остатки там прежние
    assert.ok(puts().every((e) => e.path === `/api/v3/stocks/${MAIN}`));
    assert.deepEqual([...mock.stocks(OTHER)].sort((a, b) => a[0] - b[0]), secondStocks);
    assert.ok(mock.requests('POST', `/api/v3/stocks/${OTHER}`).length >= 1);
  });

  test('проверка других складов выключается настройкой и не роняет проход, если не удалась', async (t) => {
    const off = await setup(t, { otherStocks: [[1, 5]], csv: smallCsv([0, 22, 23, 24, 25, 26]), settings: { OTHER_WAREHOUSES_CHECK_SEC: '0' } });
    await off.pass();
    assert.equal(off.mock.requests('GET', '/api/v3/warehouses').length, 0);
    assert.doesNotMatch((await off.page()).html, /продаётся с другого склада/);

    const broken = await setup(t, { otherStocks: [[1, 5]], csv: smallCsv([0, 22, 23, 24, 25, 26]) });
    broken.mock.fail({ method: 'GET', path: '/api/v3/warehouses', times: 99, action: { status: 503 } });
    const result = await broken.pass();
    assert.equal(result.status, 'ok', result.message);
    assert.match((await broken.page()).html, /Проверить другие склады не удалось: GET \/api\/v3\/warehouses: не получилось за 2 попыток/);
  });
});

describe('страница: предохранитель и подтверждение', () => {
  const halfCsv = `баркод;остаток\r\n${sampleDataLines.slice(0, Math.floor(manifest.counts.rows / 2)).join('\r\n')}\r\n`;

  test('причины, код, способ подтверждения и кнопка; POST с кодом подтверждает, следующий проход применяет', async (t) => {
    const { state, pass, page, raw, confirm, confirmed, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv });
    const blocked = await pass();
    const code = blocked.guard.code;
    const { html } = await page();
    assert.deepEqual(stateOf(html).slice(0, 2), ['warn', 'Ждёт подтверждения']);
    assert.match(html, /<h2>Предохранитель остановил проход<\/h2>\s*<p>Остатки на WB не тронуты\. Причины:<\/p>\s*<ul><li>первый запуск: файл покрывает \d+ из \d+ размеров с остатком на WB \([45]\d[.\d]*%\), порог 80%<\/li><\/ul>/);
    assert.ok(html.includes(`Код файла: <code>${code}</code>`));
    assert.ok(html.includes(`<code>node src/main.js confirm ${code}</code>`));
    assert.ok(html.includes(`<form method="post" action="/confirm"><input type="hidden" name="code" value="${code}"><button type="submit">Файл верный, применить</button></form>`));

    // неверные попытки ничего не подтверждают
    assert.equal((await confirm('deadbeef')).status, 409, 'код от другого файла');
    assert.equal((await confirm('да')).status, 400, 'не код');
    assert.equal((await confirm(code, { Origin: 'http://evil.example' })).status, 403, 'форма с чужого сайта');
    assert.equal((await confirm(code, { Host: 'evil.example' })).status, 403, 'чужое имя хоста');
    assert.equal((await raw({ path: `/confirm?code=${code}` })).status, 405, 'GET ничего не подтверждает');
    assert.deepEqual(confirmed, []);
    assert.equal(state.load().confirmed, null);
    assert.equal(puts().length, 0);

    const ok = await confirm(code);
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.location, '/');
    assert.deepEqual(confirmed, [code]);
    assert.equal(state.load().confirmed.code, code);
    const waiting = (await page()).html;
    assert.match(waiting, /<strong>Подтверждение записано\.<\/strong> Файл будет применён на следующем проходе\./);
    assert.doesNotMatch(waiting, /<button/);

    const applied = await pass();
    assert.equal(applied.status, 'ok', applied.message);
    assert.equal(puts().length, 1);
    const done = (await page()).html;
    assert.deepEqual(stateOf(done).slice(0, 2), ['ok', 'Всё применено']);
    assert.doesNotMatch(done, /Предохранитель остановил проход/);
  });

  test('подтверждать нечего — POST отклоняется; GET на /confirm ничего не подтверждает', async (t) => {
    const { pass, confirm, raw, confirmed } = await setup(t);
    await pass();
    assert.equal((await confirm('3fa91c07')).status, 409);
    assert.equal((await raw({ path: '/confirm?code=3fa91c07' })).status, 405);
    assert.equal((await raw({ path: '/no-such-page' })).status, 404);
    assert.deepEqual(confirmed, []);
  });
});

describe('страница: экранирование и токен', () => {
  test('escapeHtml', () => {
    assert.equal(escapeHtml(`<script>alert("x")</script> & 'y' \``), '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39; &#96;');
    assert.equal(escapeHtml(5), '5');
  });

  test('строка с <script> из выгрузки и из WB попадает на страницу текстом и не исполняется', async (t) => {
    const sizes = [
      { chrtId: 1, nmId: 101, vendorCode: 'A-1', techSize: 'M', skus: ['2000000000011'] },
      { chrtId: 2, nmId: 102, vendorCode: '<script>alert(3)</script>', techSize: '"><svg onload=alert(4)>', skus: ['2000000000022'] },
      { chrtId: 3, nmId: 103, vendorCode: '<b onmouseover=alert(6)>X</b>', techSize: "'><img src=x>", skus: ['2000000000033'] }, // нет в файле
      { chrtId: 4, nmId: 104, vendorCode: '<i>Z</i>', techSize: '<u>', skus: ['2000000000044'] }, // ноль в файле, остаток на другом складе
    ];
    const csv = [
      'баркод;остаток',
      '<script>alert(1)</script>;5', // баркод не из цифр
      '2000000000011;<img src=x onerror=alert(2)>', // остаток не число
      '2000000000022;7',
      '2000000000044;0',
      '9999999999999;</td><script>alert(5)</script>', // баркода нет в карточках, остаток не число
      '"><script>alert(8)</script>;1',
      '',
    ].join('\r\n');
    const { mock, pass, page, api, url } = await setup(t, {
      sizes,
      csv,
      otherStocks: [[4, 9]],
      warehouses: [{ id: MAIN, name: 'Основной склад' }, { id: OTHER, name: '<script>alert(9)</script>Северный' }],
      settings: { GUARD_MIN_ROWS_PERCENT: '0' }, // данных четыре размера: предохранитель здесь не предмет проверки
    });
    // WB отклоняет размер с текстом, похожим на разметку
    mock.fail({ method: 'PUT', action: ({ body }) => ({ status: 409, body: [{ data: [{ chrtId: body.stocks[0].chrtId }], code: '<script>alert(7)</script>', message: '<img src=x onerror=alert(7)>' }] }) });
    const result = await pass();
    assert.equal(result.status, 'partial', result.message);
    const { html, headers } = await page();

    // Ни одного тега из данных: на странице нет ни скриптов, ни картинок, ни обработчиков
    assert.equal((html.match(/<script/gi) ?? []).length, 0, 'тегов <script> на странице нет вообще');
    for (const tag of [/<img/i, /<svg/i, /<b on/i, /<i>/i, /<u>/i, /<\/td><script/i]) assert.doesNotMatch(html, tag);
    // Всё это есть на странице текстом
    for (const text of [
      'баркод «&lt;script&gt;alert(1)&lt;/script&gt;» не из одних цифр',
      'остаток «&lt;img src=x onerror=alert(2)&gt;» — не число',
      '<td>&lt;script&gt;alert(3)&lt;/script&gt;</td><td>&quot;&gt;&lt;svg onload=alert(4)&gt;</td>',
      '<td>&lt;b onmouseover=alert(6)&gt;X&lt;/b&gt;</td><td>&#39;&gt;&lt;img src=x&gt;</td>',
      'WB отклонил: &lt;script&gt;alert(7)&lt;/script&gt; &lt;img src=x onerror=alert(7)&gt;',
      '<td>&lt;script&gt;alert(9)&lt;/script&gt;Северный</td><td>&lt;i&gt;Z&lt;/i&gt;</td><td>&lt;u&gt;</td><td>9</td>',
      '&quot;&gt;&lt;script&gt;alert(8)&lt;/script&gt;',
    ]) {
      assert.ok(html.includes(text), `нет на странице: ${text}`);
    }
    // и браузеру запрещено исполнять что-либо на этой странице
    assert.equal(headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.match(headers.get('content-type'), /^text\/html; charset=utf-8$/);

    // /api/status отдаёт те же строки как данные JSON, а не как HTML
    assert.match((await fetch(`${url}api/status`)).headers.get('content-type'), /^application\/json; charset=utf-8$/);
    const model = await api();
    assert.equal(model.lists.sizesNotInFile.shown[0].vendorCode, '<b onmouseover=alert(6)>X</b>');
  });

  test('страница — один документ: без скриптов, внешних ресурсов и ссылок наружу', async (t) => {
    const { pass, page, config } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, otherStocks: secondStocks, csv: sampleCsv });
    await pass();
    const { html } = await page();
    assert.doesNotMatch(html, /<script|<link|<img|<iframe|@import|url\(/i);
    assert.doesNotMatch(html, /(src|href)="(https?:)?\/\//i);
    assert.deepEqual([...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]), ['/api/status']);
    assert.equal(config.httpHost, '127.0.0.1');
    assert.match(html, /^<!doctype html>\n<html lang="ru">/);
  });

  test('токена нет ни на странице, ни в /api/status — даже если WB вернул его в теле ошибки', async (t) => {
    const { mock, holder, pass, page, url } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, otherStocks: secondStocks, csv: sampleCsv });
    const everything = async () => `${(await page()).html}\n${await (await fetch(`${url}api/status`)).text()}`;
    assert.ok(!(await everything()).includes(FAKE_TOKEN), 'до первого прохода');

    await pass();
    assert.ok(mock.journal.every((e) => e.authorization === FAKE_TOKEN), 'сервис ходил в мок с этим токеном');
    const normal = await everything();
    assert.ok(!normal.includes(FAKE_TOKEN), 'после обычного прохода');
    for (const piece of FAKE_TOKEN.split('.')) assert.ok(!normal.includes(piece), 'и по частям');

    // WB отказал и вернул наш токен в теле ответа: текст ответа попадает в сообщение об ошибке
    mock.fail({ times: 99, action: { status: 401, body: `{"title":"unauthorized","detail":"bad token ${FAKE_TOKEN}"}` } });
    const failed = await pass();
    assert.equal(failed.status, 'error');
    assert.ok(!JSON.stringify(failed).includes(FAKE_TOKEN), 'в итоге прохода токена нет: клиент вычищает его из ответа');
    assert.match(failed.message, /WB не принял токен \(401\).*bad token \*\*\*/);
    assert.ok(!(await everything()).includes(FAKE_TOKEN), 'после ошибки с токеном в теле ответа');

    // вторая линия: даже если токен окажется в тексте исключения, сервер вычистит его из ответа
    holder.crash = { at: new Date().toISOString(), message: `fetch failed for Authorization ${FAKE_TOKEN}` };
    const crashed = await everything();
    assert.ok(!crashed.includes(FAKE_TOKEN));
    assert.match(crashed, /fetch failed for Authorization \*\*\*/);
  });

  test('модель страницы не содержит настроек с токеном', () => {
    const config = buildConfig({ WB_TOKEN: FAKE_TOKEN, WB_CONTENT_API: 'https://c.example.test', WB_MARKETPLACE_API: 'https://m.example.test', WB_WAREHOUSE_ID: '7' });
    const holder = { lastResult: null, crash: null, startedAt: new Date().toISOString(), passRunning: false, passesRun: 0, skippedTicks: 0 };
    const model = buildStatusModel({ config, holder, saved: { lastApplied: null, pending: null, confirmed: null, lastPass: null }, fileStat: null, now: Date.now() });
    const text = JSON.stringify(model) + renderPage(model);
    assert.ok(!text.includes(FAKE_TOKEN));
    assert.ok(!text.includes('example.test'), 'адресов API на странице тоже нет');
    assert.equal(model.service.warehouseId, 7);
  });
});
