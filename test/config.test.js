import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, buildConfig, describeConfig, loadConfig, parseEnvText } from '../src/config.js';

const valid = {
  WB_TOKEN: 'secret-token-value',
  WB_CONTENT_API: 'https://content.example.test',
  WB_MARKETPLACE_API: 'https://marketplace.example.test/',
  WB_WAREHOUSE_ID: '520011',
};

test('настройки: минимальный набор и значения по умолчанию', () => {
  const c = buildConfig(valid);
  assert.equal(c.token, 'secret-token-value');
  assert.equal(c.contentUrl, 'https://content.example.test');
  assert.equal(c.marketplaceUrl, 'https://marketplace.example.test'); // «/» в конце убран
  assert.equal(c.commonUrl, null);
  assert.equal(c.warehouseId, 520011);
  assert.equal(c.requestTimeoutMs, 15000);
  assert.equal(c.marketplaceIntervalMs, 1100);
  assert.equal(c.retryAttempts, 5);
  assert.equal(c.batchSize, 1000);
  assert.equal(c.logDir, 'logs');
  // лог запросов растёт примерно на 290 МБ в сутки: по умолчанию храним около недели (находка ревью: было меньше суток)
  assert.equal(c.logMaxFileBytes, 50 * 1024 * 1024);
  assert.equal(c.logMaxFiles, 40);
  assert.ok((c.logMaxFileBytes * c.logMaxFiles) / (290 * 1024 * 1024) >= 6, 'не меньше шести суток');
});

test('настройки: таймаут, интервалы, повторы и размер пачки задаются настройкой', () => {
  const c = buildConfig({
    ...valid,
    WB_REQUEST_TIMEOUT_MS: '2500',
    WB_MARKETPLACE_INTERVAL_MS: '200',
    WB_CONTENT_INTERVAL_MS: '600',
    WB_RETRY_ATTEMPTS: '3',
    WB_RETRY_BASE_MS: '500',
    WB_RETRY_MAX_MS: '8000',
    WB_BATCH_SIZE: '500',
    LOG_DIR: 'var/log',
    LOG_MAX_FILE_MB: '5',
    LOG_MAX_FILES: '3',
  });
  assert.equal(c.requestTimeoutMs, 2500);
  assert.equal(c.marketplaceIntervalMs, 200);
  assert.equal(c.contentIntervalMs, 600);
  assert.equal(c.retryAttempts, 3);
  assert.equal(c.retryBaseMs, 500);
  assert.equal(c.retryMaxMs, 8000);
  assert.equal(c.batchSize, 500);
  assert.equal(c.logDir, 'var/log');
  assert.equal(c.logMaxFileBytes, 5 * 1024 * 1024);
  assert.equal(c.logMaxFiles, 3);
});

test('настройки: без токена, адресов и склада сервис не стартует и называет всё разом', () => {
  assert.throws(
    () => buildConfig({}),
    (err) => {
      assert.ok(err instanceof ConfigError);
      assert.equal(err.problems.length, 4);
      assert.match(err.message, /WB_TOKEN: не задано/);
      assert.match(err.message, /WB_WAREHOUSE_ID: не задано/);
      assert.match(err.message, /WB_CONTENT_API: не задано/);
      assert.match(err.message, /WB_MARKETPLACE_API: не задано/);
      return true;
    },
  );
});

test('настройки: неверные значения отклоняются, токен в текст ошибки не попадает', () => {
  assert.throws(
    () =>
      buildConfig({
        ...valid,
        WB_WAREHOUSE_ID: 'Основной склад',
        WB_CONTENT_API: 'content-api',
        WB_REQUEST_TIMEOUT_MS: '0',
        WB_BATCH_SIZE: '5000',
        WB_RETRY_ATTEMPTS: 'много',
      }),
    (err) => {
      assert.equal(err.problems.length, 5);
      assert.match(err.message, /WB_WAREHOUSE_ID: «Основной склад» — нужен числовой id склада/);
      assert.match(err.message, /WB_CONTENT_API: «content-api» — не адрес/);
      assert.match(err.message, /WB_BATCH_SIZE: «5000» — нужно целое число от 1 до 1000/);
      assert.ok(!err.message.includes('secret-token-value'));
      return true;
    },
  );
});

test('настройки: токен с пробелом или кириллицей отклоняется сразу, значение не показывается', () => {
  for (const bad of ['secret token', 'secret-токен', 'Bearer\tsecret']) {
    assert.throws(
      () => buildConfig({ ...valid, WB_TOKEN: bad }),
      (err) => {
        assert.match(err.message, /WB_TOKEN: в значении есть недопустимые символы/);
        assert.ok(!err.message.includes(bad));
        return true;
      },
    );
  }
});

test('настройки: названия колонок выгрузки — по умолчанию и из настройки', () => {
  const def = buildConfig(valid);
  assert.deepEqual(def.csvBarcodeHeaders, ['баркод', 'штрихкод', 'штрих-код', 'barcode']);
  assert.deepEqual(def.csvAmountHeaders, ['остаток', 'остатки', 'количество', 'stock', 'quantity', 'qty']);
  const custom = buildConfig({ ...valid, CSV_BARCODE_HEADERS: ' Баркод, EAN ,', CSV_AMOUNT_HEADERS: 'Свободно' });
  assert.deepEqual(custom.csvBarcodeHeaders, ['баркод', 'ean']);
  assert.deepEqual(custom.csvAmountHeaders, ['свободно']);
  assert.throws(() => buildConfig({ ...valid, CSV_BARCODE_HEADERS: 'баркод;остаток' }), /CSV_BARCODE_HEADERS: .*список названий через запятую/);
  assert.throws(() => buildConfig({ ...valid, CSV_AMOUNT_HEADERS: ' , ' }), /CSV_AMOUNT_HEADERS/);
});

test('настройки прохода и предохранителя: по умолчанию и из настройки', () => {
  const def = buildConfig(valid);
  assert.equal(def.stocksFile, 'exchange/stocks.csv');
  assert.equal(def.pollIntervalMs, 60_000); // раз в минуту
  assert.equal(def.staleAfterMs, 60 * 60_000); // час
  assert.equal(def.staleAction, 'keep'); // вариант «всем 1» выключен
  assert.equal(def.fileSettleMs, 2000);
  assert.equal(def.cardsTtlMs, 600_000);
  assert.equal(def.stateDir, 'state');
  assert.deepEqual([def.guardMaxZeroedShare, def.guardZeroedMinCount, def.guardMinRowsShare], [0.1, 20, 0.8]);

  const custom = buildConfig({
    ...valid,
    STOCKS_FILE: 'D:/обмен/остатки.csv',
    POLL_INTERVAL_SEC: '10',
    STALE_AFTER_MIN: '180',
    STALE_ACTION: 'SET1',
    GUARD_MAX_ZEROED_PERCENT: '25',
    GUARD_ZEROED_MIN_COUNT: '5',
    GUARD_MIN_ROWS_PERCENT: '50',
  });
  assert.equal(custom.stocksFile, 'D:/обмен/остатки.csv');
  assert.equal(custom.pollIntervalMs, 10_000);
  assert.equal(custom.staleAfterMs, 180 * 60_000);
  assert.equal(custom.staleAction, 'set1');
  assert.deepEqual([custom.guardMaxZeroedShare, custom.guardZeroedMinCount, custom.guardMinRowsShare], [0.25, 5, 0.5]);

  assert.throws(() => buildConfig({ ...valid, STALE_ACTION: 'zero' }), /STALE_ACTION: «zero» — допустимо: keep, set1/);
  assert.throws(() => buildConfig({ ...valid, POLL_INTERVAL_SEC: '0' }), /POLL_INTERVAL_SEC/);
});

test('настройки страницы: по умолчанию 127.0.0.1:8080, адрес и порт задаются настройкой', () => {
  const def = buildConfig(valid);
  assert.equal(def.httpHost, '127.0.0.1');
  assert.equal(def.httpPort, 8080);
  assert.equal(def.otherWarehousesTtlMs, 600_000);
  const custom = buildConfig({ ...valid, HTTP_HOST: '0.0.0.0', HTTP_PORT: '9090', OTHER_WAREHOUSES_CHECK_SEC: '0' });
  assert.equal(custom.httpHost, '0.0.0.0');
  assert.equal(custom.httpPort, 9090);
  assert.equal(custom.otherWarehousesTtlMs, 0);
  assert.equal(buildConfig({ ...valid, HTTP_PORT: '0' }).httpPort, 0); // 0 — страницу не запускать
  assert.throws(() => buildConfig({ ...valid, HTTP_PORT: '70000' }), /HTTP_PORT/);
});

test('настройки: токен, вписанный не в ту настройку, в текст ошибки не попадает (находка ревью)', () => {
  // значение того же вида, что настоящий токен; собрано из кусков, чтобы проверка секретов не срабатывала на тест
  const token = ['eyJ' + 'hbGciOiJFUzI1NiJ9', 'eyJ' + 'zaWQiOiJ0ZXN0In0', 'c2lnbmF0dXJl' + 'X3Rlc3Q'].join('.');
  const cases = {
    WB_WAREHOUSE_ID: /WB_WAREHOUSE_ID: значение из \d+ символов — нужен числовой id склада/,
    WB_CONTENT_API: /WB_CONTENT_API: значение из \d+ символов — не адрес/,
    HTTP_PORT: /HTTP_PORT: значение из \d+ символов — нужно целое число/,
    STALE_ACTION: /STALE_ACTION: значение из \d+ символов — допустимо: keep, set1/,
    CSV_BARCODE_HEADERS: /CSV_BARCODE_HEADERS: значение из \d+ символов — нужен список названий/,
  };
  for (const [name, expected] of Object.entries(cases)) {
    for (const withToken of [true, false]) {
      // и когда WB_TOKEN задан тем же значением, и когда его забыли задать вовсе
      const values = { ...valid, WB_TOKEN: withToken ? token : undefined, [name]: token };
      assert.throws(
        () => buildConfig(values),
        (err) => {
          assert.ok(!err.message.includes(token), `${name}: токен целиком`);
          for (const piece of token.split('.')) assert.ok(!err.message.includes(piece), `${name}: кусок токена`);
          assert.match(err.message, expected);
          return true;
        },
      );
    }
  }
  // короткие значения по-прежнему показываются: по ним видно, что исправлять
  assert.throws(() => buildConfig({ ...valid, HTTP_PORT: 'восемьдесят' }), /HTTP_PORT: «восемьдесят» — нужно целое число/);
  // токен внутри короткого с виду значения тоже вычищается
  assert.throws(
    () => buildConfig({ ...valid, WB_TOKEN: 'secret-token-value', STALE_ACTION: 'x secret-token-value' }),
    (err) => !err.message.includes('secret-token-value') && /STALE_ACTION: «x \*\*\*»/.test(err.message),
  );
});

test('настройки: describeConfig не показывает токен', () => {
  const text = JSON.stringify(describeConfig(buildConfig(valid)));
  assert.ok(!text.includes('secret-token-value'));
  assert.match(text, /задан, 18 символов/);
});

test('настройки: разбор .env — комментарии, кавычки, пустые строки, CRLF', () => {
  assert.deepEqual(parseEnvText('# комментарий\r\n\r\nA=1\r\nB = "два слова"\r\nC=\'x=y\'\r\nбез знака равно\r\nD=\r\n'), {
    A: '1',
    B: 'два слова',
    C: 'x=y',
    D: '',
  });
});

test('настройки: переменная окружения важнее строки в .env, пустая переменная не затирает файл', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-config-'));
  try {
    const envFile = path.join(dir, '.env');
    writeFileSync(
      envFile,
      'WB_TOKEN=from-file-token\nWB_CONTENT_API=https://file.example.test\nWB_MARKETPLACE_API=https://file.example.test\nWB_WAREHOUSE_ID=1\n',
    );
    const c = loadConfig({ env: { WB_WAREHOUSE_ID: '2', WB_TOKEN: '', WB_REQUEST_TIMEOUT_MS: '900' }, envFile });
    assert.equal(c.warehouseId, 2);
    assert.equal(c.token, 'from-file-token');
    assert.equal(c.requestTimeoutMs, 900);
    // файла нет — берём только окружение
    assert.equal(loadConfig({ env: valid, envFile: path.join(dir, 'нет-такого') }).warehouseId, 520011);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
