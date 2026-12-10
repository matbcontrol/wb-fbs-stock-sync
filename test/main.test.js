// Запуск сервиса отдельным процессом, как это делает человек: node src/main.js --once.
// Процесс ходит в свой мок WB. Рабочая папка процесса — временная, без .env:
// настоящий токен в эти тесты не попадает.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FAKE_TOKEN, manifest, sampleCsv, sampleDataLines, sampleSizes, sampleWbStocks } from '../mock/fixtures.js';
import { startMockWb } from '../mock/wb-mock.js';

const MAIN = fileURLToPath(new URL('../src/main.js', import.meta.url));
const WH = 1;
const MIN = 60_000;
const smallSizes = [1, 2, 3, 4, 5, 6].map((n) => ({ chrtId: n, nmId: 100 + n, vendorCode: `A-${n}`, techSize: 'M', skus: [`20000000000${n}${n}`] }));
const smallCsv = (amounts) => `баркод;остаток\r\n${smallSizes.map((s, i) => `${s.skus[0]};${amounts[i]}`).join('\r\n')}\r\n`;

async function setup(t, { sizes = smallSizes, wbStocks = sizes.map((s) => [s.chrtId, 10]), csv = smallCsv([21, 22, 23, 24, 25, 26]), fileAgeMs = MIN, env = {}, mock: mockOpts = {} } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-main-'));
  mkdirSync(path.join(dir, 'exchange'));
  const file = path.join(dir, 'exchange', 'stocks.csv');
  if (csv !== null) {
    writeFileSync(file, csv);
    const mtime = new Date(Date.now() - fileAgeMs);
    utimesSync(file, mtime, mtime);
  }
  const mock = await startMockWb({ token: FAKE_TOKEN, sizes, stocks: { [WH]: Object.fromEntries(wbStocks) }, ...mockOpts });
  // Уборка строго по порядку: сначала остановить запущенные сервисы и дождаться их выхода,
  // потом мок, потом папка. Папку работающего процесса Windows удалить не даст.
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    await mock.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  const childEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot, // без него Node на Windows не открывает сеть
    WB_TOKEN: FAKE_TOKEN,
    WB_CONTENT_API: mock.url,
    WB_MARKETPLACE_API: mock.url,
    WB_WAREHOUSE_ID: String(WH),
    FILE_SETTLE_MS: '0',
    WB_MARKETPLACE_INTERVAL_MS: '0',
    WB_CONTENT_INTERVAL_MS: '0',
    WB_RETRY_ATTEMPTS: '2',
    WB_RETRY_BASE_MS: '1',
    WB_RETRY_MAX_MS: '5',
    HTTP_PORT: '0', // страницу в этих тестах не поднимаем; она проверяется в test/page.test.js
    ...env,
  };
  for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];

  /** Запускает node src/main.js с аргументами. Возвращает код выхода и вывод. */
  const run = (...args) =>
    new Promise((resolve) => {
      execFile(process.execPath, [MAIN, ...args], { cwd: dir, env: childEnv, timeout: 30_000 }, (err, stdout, stderr) => {
        resolve({ code: err ? (err.code ?? 'убит') : 0, stdout, stderr, out: stdout + stderr });
      });
    });
  const allLogs = () => {
    const logs = path.join(dir, 'logs');
    return existsSync(logs) ? readdirSync(logs).map((f) => readFileSync(path.join(logs, f), 'utf8')).join('\n') : '';
  };
  /** Запускает сервис в режиме постоянной работы. waitFor ждёт, пока в выводе появится нужный текст. */
  const start = (...args) => {
    const child = spawn(process.execPath, [MAIN, ...args], { cwd: dir, env: childEnv });
    children.push(child);
    const proc = { out: '', child };
    child.stdout.on('data', (chunk) => void (proc.out += chunk));
    child.stderr.on('data', (chunk) => void (proc.out += chunk));
    proc.waitFor = async (pattern, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      while (!pattern.test(proc.out)) {
        if (Date.now() > deadline) throw new Error(`не дождались ${pattern}; вывод сервиса:\n${proc.out}`);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    return proc;
  };
  return { dir, mock, run, start, allLogs, puts: () => mock.requests('PUT') };
}

/** Свободный порт на 127.0.0.1 для страницы состояния. */
const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

describe('два склада из одной выгрузки: WAREHOUSES', () => {
  test('за один запуск на каждый склад уходят его строки файла; состояние у складов раздельное; тот же файл остаток не поднимает ни на одном; маркировка один раз', async (t) => {
    const csv = `баркод;склад;остаток\r\n${smallSizes.map((s, i) => `${s.skus[0]};Основной;${21 + i}\r\n${s.skus[0]};Северный;${41 + i}\r\n`).join('')}`;
    const ten = Object.fromEntries(smallSizes.map((s) => [s.chrtId, 10]));
    const { dir, mock, run, puts } = await setup(t, {
      csv,
      env: { WB_WAREHOUSE_ID: undefined, WAREHOUSES: 'Основной:1,Северный:2' },
      mock: { warehouses: [{ id: 1, name: 'Основной склад' }, { id: 2, name: 'Склад Северный' }], stocks: { 1: { ...ten }, 2: { ...ten } } },
    });
    const first = await run('--once');
    assert.equal(first.code, 0, first.out);
    assert.match(first.stdout, /=== Склад «Основной» \(1\) ===[\s\S]*подтверждено 6[\s\S]*=== Склад «Северный» \(2\) ===[\s\S]*подтверждено 6/);
    assert.deepEqual(puts().map((p) => p.path), ['/api/v3/stocks/1', '/api/v3/stocks/2']);
    assert.deepEqual(puts()[0].body.stocks.map((s) => s.amount), [21, 22, 23, 24, 25, 26]);
    assert.deepEqual(puts()[1].body.stocks.map((s) => s.amount), [41, 42, 43, 44, 45, 46]);
    assert.deepEqual([mock.stock(1, 3), mock.stock(2, 3)], [23, 43]);
    // задания после выгрузки читаются один раз на оба склада (общий список и новые), и ещё раз новые читает маркировка
    assert.equal(mock.journal.filter((e) => e.path.startsWith('/api/v3/orders?')).length, 1, 'задания читаются один раз на все склады');
    assert.equal(mock.journal.filter((e) => e.path === '/api/v3/orders/new').length, 2, 'маркировка один раз за запуск');
    // состояние раздельное: основной склад в папке состояния, второй в подпапке со своим id
    const stateOf = (...p) => JSON.parse(readFileSync(path.join(dir, 'state', ...p, 'state.json'), 'utf8'));
    assert.equal(stateOf().lastApplied.rowCount, 6);
    assert.equal(stateOf('2').lastApplied.rowCount, 6);
    assert.equal(stateOf('2').marking, undefined, 'маркировка только в состоянии основного склада');

    // После продаж: на «Основном» у размера 1 стало 20, на «Северном» у размера 2 стало 41. Файл тот же.
    mock.resetStocks(1, [[1, 20], [2, 22], [3, 23], [4, 24], [5, 25], [6, 26]]);
    mock.resetStocks(2, [[1, 41], [2, 41], [3, 43], [4, 44], [5, 45], [6, 50]]);
    const second = await run('--once');
    assert.equal(second.code, 0, second.out);
    assert.equal(second.stdout.match(/у 1 размера на WB меньше, чем в файле: файл тот же, обратно не поднимаем/g).length, 2);
    assert.deepEqual(puts().slice(2).map((p) => [p.path, p.body.stocks]), [['/api/v3/stocks/2', [{ chrtId: 6, amount: 46 }]]], 'ушло только уменьшение на втором складе');
    assert.deepEqual([mock.stock(1, 1), mock.stock(2, 2)], [20, 41], 'остаток обратно не поднят');
  });
});

describe('один проход: node src/main.js --once', () => {
  test('демо-данные: сводка по-русски, код выхода 0, токена нет ни в выводе, ни в логах', async (t) => {
    const M = manifest.counts;
    const { dir, mock, run, allLogs, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: sampleCsv });
    const first = await run('--once');
    assert.equal(first.code, 0, first.out);
    assert.equal(first.stderr, '');
    const lines = first.stdout.trimEnd().split('\n');
    assert.match(lines[0], /^Проход \d\d\.\d\d\.\d{4} \d\d:\d\d:\d\d, режим: запись, длился [\d.]+ с$/);
    assert.match(lines[1], new RegExp(`^Файл: exchange[\\\\/]stocks\\.csv, строк: ${M.rows}, изменён 1 мин назад, код файла [0-9a-f]{8}$`));
    assert.equal(lines[2], `Размеров в карточках WB: ${M.sizes}; остаток из файла известен для ${M.desired}`);
    assert.match(lines[3], /^Совпадает с WB: \d+; к изменению: (\d+) \(из них обнуляется: \d+\)$/);
    const changed = Number(/к изменению: (\d+)/.exec(lines[3])[1]);
    assert.equal(changed, manifest.plan.toChange);
    assert.equal(lines[4], `Итог по размерам: подтверждено ${changed}, не подтверждено 0, отклонено WB 0, не отправлено 0`);
    assert.match(lines[5], /^Сборочных заданий после выгрузки \(с [^)]+\): 0, размеров с заданиями: 0$/);
    assert.equal(
      lines[6],
      `В отчёте: замечаний по строкам файла: ${M.issues}; размеров пропущено из-за некорректных строк: ${M.skippedSizes}; баркодов без карточек: ${M.unknownBarcodes}; размеров WB нет в файле: ${M.sizesNotInFile}; размеров с двумя баркодами (остатки сложены): ${M.summedSizes}`,
    );
    assert.equal(lines[7], `ГОТОВО: всё применено и подтверждено: подтверждено ${changed}, не подтверждено 0, отклонено WB 0, не отправлено 0`);
    assert.equal(lines[8], 'Маркированные задания: маркированных заданий: 0; код приложен: 0; нет кода маркировки: 0; не доделано: 0; ошибок: 0');
    assert.match(lines[9], /^Лог запросов: logs[\\/]wb-sync\.log; журнал изменений: logs[\\/]changes\.log$/);
    assert.equal(lines.length, 10, 'сводка короткая');

    // Токена нет: ни в выводе, ни в одном файле логов и состояния
    assert.ok(mock.journal.every((e) => e.authorization === FAKE_TOKEN), 'процесс ходил в мок с этим токеном');
    assert.ok(!first.out.includes(FAKE_TOKEN));
    assert.ok(!allLogs().includes(FAKE_TOKEN));
    assert.ok(!readFileSync(path.join(dir, 'state', 'state.json'), 'utf8').includes(FAKE_TOKEN));
    assert.ok(allLogs().includes('"Authorization":"***"'));

    // Журнал изменений — отдельный файл, по строке на изменённый размер
    const journal = readFileSync(path.join(dir, 'logs', 'changes.log'), 'utf8').trimEnd().split('\n');
    assert.equal(journal.length, changed);
    assert.deepEqual(Object.keys(JSON.parse(journal[0])), ['ts', 'level', 'event', 'pass', 'warehouseId', 'chrtId', 'vendorCode', 'techSize', 'was', 'file', 'orders', 'set', 'actual', 'result', 'lines']);

    // Повторный запуск: менять нечего, записи нет
    const second = await run('--once');
    assert.equal(second.code, 0, second.out);
    assert.match(second.stdout, /ГОТОВО: изменений нет: остатки на WB уже совпадают с файлом/);
    assert.equal(puts().length, 1);
  });

  test('применено не всё (WB не подтвердил часть размеров): код выхода 1', async (t) => {
    const { mock, run } = await setup(t);
    mock.fail({ method: 'PUT', action: { status: 204, body: '' } }); // WB ответил 204, но остатки не изменил
    const result = await run('--once');
    assert.equal(result.code, 1, result.out);
    assert.match(result.stdout, /Итог по размерам: подтверждено 0, не подтверждено 6, отклонено WB 0, не отправлено 0/);
    assert.match(result.stdout, /ПРИМЕНЕНО НЕ ВСЁ: /);
  });

  test('WB недоступен: код выхода 1, в сводке причина и счёт неотправленного', async (t) => {
    const { mock, run } = await setup(t);
    mock.fail({ method: 'PUT', times: 99, action: { status: 503 } });
    const result = await run('--once');
    assert.equal(result.code, 1, result.out);
    assert.match(result.stdout, /ОШИБКА: проход остановлен: PUT \/api\/v3\/stocks\/1: не получилось за 2 попыток, последняя причина: WB ответил 503/);
    assert.match(result.stdout, /не отправлено 6/);
  });

  test('файл устарел: код выхода 1, в WB ничего не ушло', async (t) => {
    const { mock, run } = await setup(t, { fileAgeMs: 2 * 24 * 60 * MIN });
    const result = await run('--once');
    assert.equal(result.code, 1, result.out);
    assert.match(result.stdout, /ФАЙЛ УСТАРЕЛ: файл выгрузки не обновлялся 2880 мин \(порог 60 мин\): остатки на WB не тронуты/);
    // маркированные задания от файла остатков не зависят: новые задания читаются, записи нет
    assert.deepEqual(mock.journal.map((e) => `${e.method} ${e.path}`), ['GET /api/v3/orders/new']);
  });

  test('файла нет: код выхода 1', async (t) => {
    const { mock, run } = await setup(t, { csv: null });
    const result = await run('--once');
    assert.equal(result.code, 1, result.out);
    assert.match(result.stdout, /Файл: не найден\nФАЙЛА НЕТ: файла выгрузки нет: остатки на WB не тронуты/);
    assert.deepEqual(mock.journal.map((e) => `${e.method} ${e.path}`), ['GET /api/v3/orders/new']);
  });
});

describe('время в консоли — местное, как на странице', () => {
  // Сервису задаём часовой пояс, заведомо отличный от UTC: Владивосток, UTC+10.
  const TZ = 'Asia/Vladivostok';
  const inZone = (date, timeZone) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-GB', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
        .formatToParts(date)
        .map((x) => [x.type, x.value]),
    );
    return { date: `${p.day}.${p.month}.${p.year}`, minute: `${p.hour}:${p.minute}` };
  };
  /** Допускаем, что между запуском и проверкой сменилась минута. */
  const around = (timeZone, pick) => [0, -60_000, 60_000].map((shift) => pick(inZone(new Date(Date.now() + shift), timeZone)));

  test('сводка одного прохода печатает местное время, а не UTC', async (t) => {
    const { run } = await setup(t, { env: { TZ } });
    const result = await run('--once');
    assert.equal(result.code, 0, result.out);
    const printed = /^Проход (\d\d\.\d\d\.\d{4}) (\d\d:\d\d):\d\d, режим/.exec(result.stdout);
    assert.ok(printed, result.stdout);
    assert.ok(around(TZ, (x) => `${x.date} ${x.minute}`).includes(`${printed[1]} ${printed[2]}`), `напечатано ${printed[1]} ${printed[2]}`);
    assert.ok(!around('UTC', (x) => `${x.date} ${x.minute}`).includes(`${printed[1]} ${printed[2]}`), 'это не UTC');
    assert.doesNotMatch(result.stdout, /UTC/);
  });

  test('постоянный режим: время в строке прохода то же, что на странице', async (t) => {
    const port = await freePort();
    const { start } = await setup(t, { env: { TZ, POLL_INTERVAL_SEC: '1', HTTP_PORT: String(port) } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    const stamp = /^(\d\d:\d\d):\d\d всё применено и подтверждено/m.exec(service.out);
    assert.ok(stamp, service.out);
    assert.ok(around(TZ, (x) => x.minute).includes(stamp[1]), `в консоли ${stamp[1]}`);
    assert.ok(!around('UTC', (x) => x.minute).includes(stamp[1]), 'это не UTC');

    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    const onPage = /<dt>Начат<.dt><dd>(\d\d\.\d\d\.\d{4}) (\d\d:\d\d):\d\d<.dd>/.exec(html);
    assert.ok(onPage, 'время начала прохода на странице');
    assert.ok(around(TZ, (x) => `${x.date} ${x.minute}`).includes(`${onPage[1]} ${onPage[2]}`), `на странице ${onPage[1]} ${onPage[2]}`);
  });
});

describe('предохранитель и подтверждение из командной строки', () => {
  const halfCsv = `баркод;остаток\r\n${sampleDataLines.slice(0, Math.floor(manifest.counts.rows / 2)).join('\r\n')}\r\n`;

  test('стоп: код выхода 2 и подсказка, как подтвердить; с --confirm=КОД файл применяется', async (t) => {
    const { run, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv });
    const blocked = await run('--once');
    assert.equal(blocked.code, 2, blocked.out);
    assert.match(blocked.stdout, /ЖДЁТ ПОДТВЕРЖДЕНИЯ: сработал предохранитель: первый запуск: файл покрывает/);
    const hint = /Чтобы применить этот файл: node src\/main\.js --once (--confirm=[0-9a-f]{8})/.exec(blocked.stdout);
    assert.ok(hint, blocked.stdout);
    assert.equal(puts().length, 0);

    assert.equal((await run('--once', '--confirm=deadbeef')).code, 2, 'чужой код не подходит');
    assert.equal(puts().length, 0);

    const applied = await run('--once', hint[1]);
    assert.equal(applied.code, 0, applied.out);
    assert.match(applied.stdout, /ГОТОВО: всё применено и подтверждено/);
    assert.equal(puts().length, 1);
  });

  test('команда confirm записывает подтверждение, следующий обычный проход его использует', async (t) => {
    const { run, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv });
    const blocked = await run('--once');
    const code = /--confirm=([0-9a-f]{8})/.exec(blocked.stdout)[1];
    const confirm = await run('confirm', code);
    assert.equal(confirm.code, 0, confirm.out);
    assert.match(confirm.stdout, new RegExp(`Подтверждение ${code} записано`));
    assert.equal(puts().length, 0, 'сама команда confirm в WB не ходит');
    assert.equal((await run('--once')).code, 0);
    assert.equal(puts().length, 1);
  });
});

describe('постоянная работа: node src/main.js', () => {
  const halfCsv = `баркод;остаток\r\n${sampleDataLines.slice(0, Math.floor(manifest.counts.rows / 2)).join('\r\n')}\r\n`;

  test('проход раз в интервал: первый применяет файл, следующие ничего не шлют', async (t) => {
    const { start, puts } = await setup(t, { env: { POLL_INTERVAL_SEC: '1' } });
    const service = start();
    await service.waitFor(/изменений нет: остатки на WB уже совпадают с файлом/);
    assert.match(service.out, /^Сервис запущен: файл exchange[\\/]stocks\.csv, склад 1, проход раз в 1 с\. Остановить: Ctrl\+C\n/);
    assert.match(service.out, /\d\d:\d\d:\d\d всё применено и подтверждено: подтверждено 6, не подтверждено 0, отклонено WB 0, не отправлено 0\n/);
    assert.equal(puts().length, 1);
    assert.ok(!service.out.includes(FAKE_TOKEN));
  });

  test('стоп предохранителя сервис не роняет: каждый проход напоминает о коде, в WB ничего не уходит', async (t) => {
    const { start, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv, env: { POLL_INTERVAL_SEC: '1' } });
    const service = start();
    await service.waitFor(/(сработал предохранитель[^\n]*нужен код подтверждения [0-9a-f]{8}\n[^]*){2}/);
    assert.equal(puts().length, 0);
  });

  test('--confirm=КОД без --once не теряется: подтверждение записывается, файл применяется', async (t) => {
    const { run, start, puts } = await setup(t, { sizes: sampleSizes, wbStocks: sampleWbStocks, csv: halfCsv, env: { POLL_INTERVAL_SEC: '1' } });
    const code = /--confirm=([0-9a-f]{8})/.exec((await run('--once')).stdout)[1];
    assert.equal(puts().length, 0);

    const service = start(`--confirm=${code}`);
    await service.waitFor(/изменений нет: остатки на WB уже совпадают с файлом/);
    assert.match(service.out, new RegExp(`^Подтверждение ${code} записано: файл с этим кодом будет применён, даже если сработает предохранитель\\.\\nСервис запущен`));
    assert.match(service.out, /всё применено и подтверждено/);
    assert.equal(puts().length, 1);
  });
});

describe('страница состояния в постоянном режиме', () => {
  test('поднимается вместе с сервисом на 127.0.0.1 и порту из настройки, показывает итог прохода', async (t) => {
    const port = await freePort();
    const { start } = await setup(t, { env: { POLL_INTERVAL_SEC: '1', HTTP_PORT: String(port) } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    assert.ok(service.out.includes(`Остановить: Ctrl+C\nСтраница состояния: http://127.0.0.1:${port}/\n`), service.out);
    const res = await fetch(`http://127.0.0.1:${port}/`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.ok(html.includes('<div class="state ok"><h1>Всё применено</h1>'));
    assert.ok(html.includes('<dt>Подтверждено</dt><dd>6</dd>'));
    assert.ok(!html.includes(FAKE_TOKEN));
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(status.state.key, 'ok');
    assert.equal(status.service.warehouseId, 1);
  });

  test('проход упал (папка состояния недоступна): сервис жив, падение видно на странице, а не только в консоли', async (t) => {
    const port = await freePort();
    const { dir, start } = await setup(t, { env: { POLL_INTERVAL_SEC: '1', HTTP_PORT: String(port) } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    // папка состояния пропала, на её месте файл: сервис не сможет записать состояние
    rmSync(path.join(dir, 'state'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    writeFileSync(path.join(dir, 'state'), 'это файл, а не папка');
    await service.waitFor(/проход упал: [\s\S]*проход упал: /); // упал дважды: сервис не остановился после первого падения
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /<div class="state bad"><h1>Проход упал<.h1><p>(EEXIST|ENOTDIR|ENOENT): [^<]+<.p>/);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(status.state.key, 'crashed');
    assert.ok(status.service.passesRun >= 2);
  });

  test('порт занят: сервис говорит об этом и работает без страницы', async (t) => {
    const busy = net.createServer();
    await new Promise((resolve) => busy.listen(0, '127.0.0.1', resolve));
    t.after(() => busy.close());
    const { start, puts } = await setup(t, { env: { POLL_INTERVAL_SEC: '1', HTTP_PORT: String(busy.address().port) } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    assert.ok(
      service.out.includes(`Страница состояния не запущена (EADDRINUSE): адрес 127.0.0.1:${busy.address().port} занят или недоступен. Сервис работает без страницы; другой порт задаётся настройкой HTTP_PORT.`),
      service.out,
    );
    assert.equal(puts().length, 1);
  });

  test('--once и --dry-run страницу не поднимают', async (t) => {
    const port = await freePort();
    const { run } = await setup(t, { env: { HTTP_PORT: String(port) } });
    const result = await run('--once');
    assert.equal(result.code, 0, result.out);
    assert.doesNotMatch(result.out, /Страница состояния/);
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
  });
});

describe('папки логов и состояния недоступны (находки ревью)', () => {
  test('запись лога сломалась во время работы: сервис не завершается, падение прохода видно на странице', async (t) => {
    const port = await freePort();
    const { dir, start } = await setup(t, { env: { POLL_INTERVAL_SEC: '1', HTTP_PORT: String(port) } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    // Папка логов пропала, на её месте файл: писать лог больше некуда.
    renameSync(path.join(dir, 'logs'), path.join(dir, 'logs-old'));
    writeFileSync(path.join(dir, 'logs'), 'это файл, а не папка');
    await service.waitFor(/проход упал: [\s\S]*проход упал: /); // два падения подряд: после первого сервис жив
    assert.equal(service.child.exitCode, null, `сервис не завершился сам:\n${service.out}`);
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /<div class="state bad"><h1>Проход упал<.h1><p>(ENOTDIR|ENOENT|EEXIST): /);
  });

  test('папка состояния пропала во время работы: проход падает, сервис жив, падение на странице', async (t) => {
    const port = await freePort();
    const { dir, start } = await setup(t, { env: { POLL_INTERVAL_SEC: '1', HTTP_PORT: String(port) } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    rmSync(path.join(dir, 'state'), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    writeFileSync(path.join(dir, 'state'), 'это файл, а не папка');
    await service.waitFor(/проход упал: [\s\S]*проход упал: /);
    assert.equal(service.child.exitCode, null);
    const status = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(status.state.key, 'crashed');
  });

  for (const [what, variable, expected] of [
    ['состояния', 'STATE_DIR', /^Папка состояния «not-a-dir» недоступна для записи \((EEXIST|ENOTDIR|ENOENT)\)\. Сервис не запущен, в WB запросов не было\.\n$/],
    ['логов', 'LOG_DIR', /^Папка логов «not-a-dir» недоступна для записи \((EEXIST|ENOTDIR|ENOENT)\)\. Сервис не запущен, в WB запросов не было\.\n$/],
  ]) {
    test(`папка ${what} недоступна уже при запуске: понятный отказ до первого запроса в WB, а не запись и стек`, async (t) => {
      const { dir, mock, run } = await setup(t, { env: { [variable]: 'not-a-dir' } });
      writeFileSync(path.join(dir, 'not-a-dir'), 'это файл, а не папка');
      for (const args of [['--once'], []]) {
        const result = await run(...args);
        assert.equal(result.code, 1, result.out);
        assert.match(result.stderr, expected);
      }
      assert.equal(mock.journal.length, 0, 'раньше остатки успевали записаться, а потом сервис падал');
    });
  }
});

describe('второй экземпляр сервиса (находка ревью)', () => {
  test('пока сервис работает, второй запуск с записью отказывается; сухой прогон и confirm работают', async (t) => {
    const { dir, start, run, puts } = await setup(t, { env: { POLL_INTERVAL_SEC: '60' } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    const lock = JSON.parse(readFileSync(path.join(dir, 'state', 'service.lock'), 'utf8'));
    assert.equal(lock.pid, service.child.pid);

    for (const args of [['--once'], []]) {
      const second = await run(...args);
      assert.equal(second.code, 1, second.out);
      assert.match(second.stderr, new RegExp(`^Сервис уже работает с этой папкой состояния \\(процесс ${service.child.pid}, запущен [^)]+\\)\\. Второй экземпляр не запущен, в WB запросов не было\\.`));
    }
    assert.equal(puts().length, 1, 'второй экземпляр в WB не писал');

    assert.equal((await run('--dry-run')).code, 0, 'сухой прогон ничего не пишет, ему замок не нужен');
    assert.equal((await run('confirm', '3fa91c07')).code, 0, 'подтверждение для работающего сервиса тоже');
    assert.equal(service.child.exitCode, null);
  });

  test('сервис убит, замок остался: следующий запуск видит, что процесса нет, и работает', async (t) => {
    const { dir, start, run } = await setup(t, { env: { POLL_INTERVAL_SEC: '60' } });
    const service = start();
    await service.waitFor(/всё применено и подтверждено/);
    const exited = new Promise((resolve) => service.child.once('exit', resolve));
    service.child.kill('SIGKILL'); // жёстко, без уборки за собой
    await exited;
    assert.ok(existsSync(path.join(dir, 'state', 'service.lock')), 'замок от убитого процесса остался');

    const next = await run('--once');
    assert.equal(next.code, 0, next.out);
    assert.match(next.stdout, /изменений нет/);
    assert.equal(existsSync(path.join(dir, 'state', 'service.lock')), false, 'после одного прохода замок снят');
  });

  test('один проход снимает замок за собой и при ошибке', async (t) => {
    const { dir, mock, run } = await setup(t);
    mock.fail({ method: 'PUT', times: 99, action: { status: 503 } });
    assert.equal((await run('--once')).code, 1);
    assert.equal(existsSync(path.join(dir, 'state', 'service.lock')), false);
    mock.clearFaults();
    assert.equal((await run('--once')).code, 0);
  });
});

describe('код подтверждения с опечаткой', () => {
  test('запуск отказывается с объяснением и в WB не ходит — в любом режиме', async (t) => {
    const { mock, run } = await setup(t);
    for (const args of [['--confirm=да'], ['--once', '--confirm='], ['--once', '--confirm=3fa91c0'], ['--dry-run', '--confirm=3fa91c07x'], ['confirm'], ['confirm', 'код']]) {
      const result = await run(...args);
      assert.equal(result.code, 1, args.join(' '));
      assert.match(result.stderr, /^Код подтверждения «[^»]*» не похож на код файла: нужно 8 знаков из сводки прохода, например --confirm=3fa91c07\n$/, args.join(' '));
    }
    assert.equal(mock.journal.length, 0);
  });

  test('регистр и пробелы в коде не важны', async (t) => {
    const { run } = await setup(t);
    const result = await run('confirm', ' 3FA91C07 ');
    assert.equal(result.code, 0, result.out);
    assert.match(result.stdout, /Подтверждение 3fa91c07 записано/);
  });
});

describe('сухой прогон сильнее остальных флагов', () => {
  // Находка ревью: «--dry-run --once» выполнял настоящую запись, потому что побеждал последний флаг.
  for (const args of [
    ['--dry-run', '--once'],
    ['--once', '--dry-run'],
    ['--dry-run', '--once', '--confirm=3fa91c07'],
    ['confirm', '3fa91c07', '--dry-run'],
  ]) {
    test(`node src/main.js ${args.join(' ')}: в WB ничего не пишется`, async (t) => {
      const { mock, run, puts, dir } = await setup(t);
      const result = await run(...args);
      assert.equal(result.code, 0, result.out);
      assert.match(result.stdout, /СУХОЙ ПРОГОН: сухой прогон: изменил бы 6 размеров, на WB ничего не отправлено/);
      assert.equal(puts().length, 0);
      assert.deepEqual([1, 2, 3].map((id) => mock.stock(WH, id)), [10, 10, 10]);
      assert.equal(existsSync(path.join(dir, 'state', 'state.json')), false, 'сухой прогон не пишет и состояние');
    });
  }
});

describe('сухой прогон: node src/main.js --dry-run', () => {
  test('показывает изменения, ничего не пишет, код выхода 0', async (t) => {
    const { mock, run, puts } = await setup(t, { csv: smallCsv([10, 22, 0, 10, 10, 10]) });
    const result = await run('--dry-run');
    assert.equal(result.code, 0, result.out);
    assert.match(result.stdout, /режим: сухой прогон/);
    assert.match(result.stdout, /Изменения \(первые 2 из 2\):\n {2}A-2 M \(размер 2\): 10 → 22\n {2}A-3 M \(размер 3\): 10 → 0\n/);
    assert.match(result.stdout, /СУХОЙ ПРОГОН: сухой прогон: изменил бы 2 размера, на WB ничего не отправлено/);
    assert.equal(puts().length, 0);
    assert.equal(mock.stock(WH, 2), 10);
    assert.ok(!result.out.includes(FAKE_TOKEN));
  });
});

describe('настройки и справка', () => {
  test('без токена и склада: понятный список, код выхода 1, в WB не ходит', async (t) => {
    const { mock, run } = await setup(t, { env: { WB_TOKEN: undefined, WB_WAREHOUSE_ID: undefined } });
    const result = await run('--once');
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Настройки не приняты:\n {2}- WB_TOKEN: не задано[^\n]*\n {2}- WB_WAREHOUSE_ID: не задано/);
    assert.equal(mock.journal.length, 0);
  });

  test('--help и незнакомый аргумент', async (t) => {
    const { run } = await setup(t);
    const help = await run('--help');
    assert.equal(help.code, 0);
    assert.match(help.stdout, /--once\s+один проход и выход/);
    assert.match(help.stdout, /0 — всё в порядке, 1 — ошибки, 2 — проход ждёт подтверждения/);
    const unknown = await run('--onse');
    assert.equal(unknown.code, 1);
    assert.match(unknown.stderr, /Не понял: --onse/);
  });
});
