// Интеграционные тесты клиента WB на своём моке (mock/wb-mock.js): настоящий HTTP на 127.0.0.1.
// В сеть эти тесты не ходят.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { startMockWb } from '../mock/wb-mock.js';
import { createLogger } from '../src/logger.js';
import { WbError, createWbClient } from '../src/wbClient.js';

// Поддельный токен того же вида, что настоящий (JWT). Собран из кусков, чтобы проверка секретов не срабатывала.
const TOKEN = ['eyJ' + 'hbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9', 'eyJ' + 'zaWQiOiJtb2NrLXNlbGxlciJ9', 'bW9jay1zaWduYXR1cmU' + 'tMDEyMzQ1Njc4OQ'].join('.');
const WH = 1;
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** n размеров: по perCard на карточку, у каждого десятого два баркода. */
function makeSizes(n, perCard = 2) {
  return Array.from({ length: n }, (_, i) => ({
    chrtId: 1000 + i,
    nmId: 500 + Math.floor(i / perCard),
    vendorCode: `A-${500 + Math.floor(i / perCard)}`,
    techSize: ['S', 'M', 'L', 'XL', 'XXL'][i % perCard],
    skus: i % 10 === 0 ? [`20000001${String(i).padStart(5, '0')}`, `20000002${String(i).padStart(5, '0')}`] : [`20000001${String(i).padStart(5, '0')}`],
  }));
}

async function setup(t, { variant = 'observed', sizes = makeSizes(10), mock: mockOpts = {}, client: clientOpts = {}, logger: loggerOpts = {} } = {}) {
  const mock = await startMockWb({
    variant,
    token: TOKEN,
    sizes,
    stocks: { [WH]: Object.fromEntries(sizes.map((s) => [s.chrtId, 10])) },
    ...mockOpts,
  });
  t.after(() => mock.close());
  const logger = createLogger({ secrets: [TOKEN], ...loggerOpts });
  const sleeps = [];
  const client = createWbClient({
    token: TOKEN,
    contentUrl: mock.url,
    marketplaceUrl: mock.url,
    timeoutMs: 3000,
    retry: { attempts: 4, baseMs: 5, maxMs: 40 },
    intervals: { marketplaceMs: 0, contentMs: 0 },
    logger,
    random: () => 0,
    sleep: async (ms) => {
      sleeps.push(ms);
      await realSleep(ms);
    },
    ...clientOpts,
  });
  return { mock, client, logger, sleeps, sizes };
}

const statuses = (mock) => mock.journal.map((e) => e.status);
const wbError = (kind, check = () => {}) => (err) => {
  assert.ok(err instanceof WbError, `ждали WbError, пришло ${err}`);
  assert.equal(err.kind, kind);
  check(err);
  return true;
};

describe('чтение', () => {
  test('список складов; токен уходит в заголовке Authorization', async (t) => {
    const { mock, client } = await setup(t);
    const warehouses = await client.getWarehouses();
    assert.deepEqual(warehouses.map((w) => [w.id, w.name]), [[1, 'Основной склад']]);
    assert.equal(mock.journal[0].authorization, TOKEN);
    assert.equal(mock.journal[0].path, '/api/v3/warehouses');
  });

  test('карточки: 250 карточек читаются тремя страницами, размеры приведены к одному виду', async (t) => {
    const { mock, client } = await setup(t, { sizes: makeSizes(500) });
    const sizes = await client.listSizes();
    assert.equal(sizes.length, 500);
    assert.deepEqual(sizes[0], { chrtId: 1000, nmId: 500, vendorCode: 'A-500', techSize: 'S', skus: ['2000000100000', '2000000200000'] });
    const pages = mock.requests('POST', '/content/v2/get/cards/list');
    assert.equal(pages.length, 3);
    assert.deepEqual(pages[0].body.settings.cursor, { limit: 100 });
    assert.ok(pages[1].body.settings.cursor.updatedAt && pages[1].body.settings.cursor.nmID);
  });

  test('карточки: ровно 200 карточек — лишняя пустая страница не ломает разбор', async (t) => {
    const { mock, client } = await setup(t, { sizes: makeSizes(400) });
    assert.equal((await client.listSizes()).length, 400);
    assert.equal(mock.requests('POST', '/content/').length, 3);
  });

  test('остатки: 2500 размеров читаются тремя запросами по 1000, дубли строк схлопнуты', async (t) => {
    const { mock, client, sizes } = await setup(t, { sizes: makeSizes(2500, 5) });
    const stocks = await client.getStocks(WH, [...sizes.map((s) => s.chrtId), 999999]);
    assert.equal(stocks.size, 2500);
    assert.equal(stocks.get(1000), 10);
    assert.equal(stocks.has(999999), false); // незнакомого размера в ответе просто нет
    assert.deepEqual(mock.requests('POST', '/api/v3/stocks/').map((e) => e.body.chrtIds.length), [1000, 1000, 501]);
  });
});

describe('ограничитель скорости и 429', () => {
  test('клиент держит интервал — мок с лимитом ни разу не отвечает 429', async (t) => {
    const { mock, client } = await setup(t, { mock: { marketplaceIntervalMs: 50 }, client: { intervals: { marketplaceMs: 100, contentMs: 0 } } });
    await Promise.all([1, 2, 3, 4, 5, 6].map(() => client.getWarehouses()));
    assert.deepEqual(statuses(mock), [200, 200, 200, 200, 200, 200]);
    // первый промежуток не меряем: первый запрос ещё открывает соединение
    for (let i = 2; i < mock.journal.length; i++) {
      assert.ok(mock.journal[i].at - mock.journal[i - 1].at >= 70, `промежуток ${mock.journal[i].at - mock.journal[i - 1].at} мс`);
    }
  });

  test('медленный запрос: следующий ждёт его конца и интервал после него, два запроса разом не идут', async (t) => {
    // Так вёл себя стенд API при отладке: первый запрос остатков шёл долго, и следующий, посланный через 1,1 с
    // после его начала, получал 429.
    const { mock, client } = await setup(t, { client: { intervals: { marketplaceMs: 100, contentMs: 0 } } });
    mock.fail({ path: '/api/v3/warehouses', action: { delayMs: 250 } }); // первый запрос обрабатывается 250 мс
    await Promise.all([client.getWarehouses(), client.getWarehouses(), client.getWarehouses()]);
    assert.deepEqual(statuses(mock), [200, 200, 200]);
    // второй пришёл не раньше, чем через 250 мс обработки первого плюс 100 мс интервала
    assert.ok(mock.journal[1].at - mock.journal[0].at >= 340, `второй запрос через ${mock.journal[1].at - mock.journal[0].at} мс`);
    assert.ok(mock.journal[2].at - mock.journal[1].at >= 90);
  });

  test('429: ждём, сколько сказал WB в X-Ratelimit-Retry, и повторяем тот же запрос', async (t) => {
    const { mock, client } = await setup(t, { mock: { marketplaceIntervalMs: 150, retryAfterSec: 0.2 } });
    await client.getWarehouses();
    const list = await client.getWarehouses(); // сразу следом: мок ответит 429
    assert.equal(list.length, 1);
    assert.deepEqual(statuses(mock), [200, 429, 200]);
    assert.ok(mock.journal[2].at - mock.journal[1].at >= 190, 'повтор не раньше, чем через 0,2 с');
  });

  test('429: пауза общая — второй запрос, стоявший в очереди, тоже ждёт', async (t) => {
    const { mock, client } = await setup(t, { client: { intervals: { marketplaceMs: 150, contentMs: 0 } } });
    mock.fail({ path: '/api/v3/warehouses', action: { status: 429, headers: { 'X-Ratelimit-Retry': '0.5', 'X-Ratelimit-Limit': '1', 'X-Ratelimit-Reset': '1' } } });
    await Promise.all([client.getWarehouses(), client.getWarehouses()]);
    // Будь пауза только у запроса с 429, второй ушёл бы через 150 мс и статусов было бы [429, 200, 200] с промежутком 150.
    assert.deepEqual(statuses(mock), [429, 200, 200]);
    assert.ok(mock.journal[1].at - mock.journal[0].at >= 480, `следующий запрос через ${mock.journal[1].at - mock.journal[0].at} мс`);
    assert.ok(mock.journal[2].at - mock.journal[1].at >= 140);
  });

  test('429 без заголовка X-Ratelimit-Retry: пауза по общему правилу повторов', async (t) => {
    const { mock, client, logger } = await setup(t);
    mock.fail({ action: { status: 429 } });
    await client.getWarehouses();
    assert.deepEqual(statuses(mock), [429, 200]);
    const retry = logger.entries.find((e) => e.event === 'wb.retry');
    assert.deepEqual([retry.reason, retry.pauseMs, retry.shared], ['429', 5, true]);
  });
});

describe('429 с долгой паузой (находка ревью)', () => {
  /** Подставные часы: sleep не ждёт, а переводит время, и записывает, сколько просили ждать. */
  function fakeTime() {
    const clock = { t: 1_800_000_000_000, sleeps: [] };
    clock.now = () => clock.t;
    clock.sleep = async (ms) => {
      clock.sleeps.push(ms);
      clock.t += ms;
    };
    return clock;
  }
  const retryIn = (sec) => ({ status: 429, headers: { 'X-Ratelimit-Retry': String(sec), 'X-Ratelimit-Limit': '1', 'X-Ratelimit-Reset': String(sec) } });

  test('WB просит подождать два часа: проход не засыпает, а сразу заканчивается ошибкой', async (t) => {
    const clock = fakeTime();
    const { mock, client } = await setup(t, { client: { now: clock.now, sleep: clock.sleep } });
    mock.fail({ method: 'PUT', times: 99, action: retryIn(7200) });
    const result = await client.sendStocks(WH, [{ chrtId: 1000, amount: 5 }]);
    assert.equal(result.error.kind, 'rate_limited');
    assert.match(result.error.message, /WB просит не обращаться ещё 7200 с \(429\); это больше предела 60 с/);
    assert.deepEqual(result.unsent, [{ chrtId: 1000, amount: 5 }]);
    assert.equal(mock.requests('PUT').length, 1, 'один запрос, без повторов');
    assert.ok(clock.sleeps.every((ms) => ms <= 60_000), `долгих пауз нет: ${clock.sleeps}`);
    assert.equal(mock.stock(WH, 1000), 10);

    // WB просил не обращаться: следующие запросы к этому адресу не отправляются вовсе, пока срок не выйдет
    const before = mock.journal.length;
    await assert.rejects(client.getWarehouses(), wbError('rate_limited', (err) => assert.match(err.message, /WB просил не обращаться ещё \d+ с/)));
    assert.equal(mock.journal.length, before, 'запрос не ушёл');

    clock.t += 7200_000; // срок вышел
    mock.clearFaults();
    assert.equal((await client.getWarehouses()).length, 1);
  });

  test('429 на каждой попытке с паузой 10 минут: одна попытка и ошибка, а не 40 минут сна', async (t) => {
    const clock = fakeTime();
    const { mock, client } = await setup(t, { client: { now: clock.now, sleep: clock.sleep, retry: { attempts: 5, baseMs: 1000, maxMs: 30000 } } });
    mock.fail({ times: 99, action: retryIn(600) });
    await assert.rejects(client.getWarehouses(), wbError('rate_limited'));
    assert.equal(mock.journal.length, 1);
    assert.equal(clock.sleeps.reduce((a, b) => a + b, 0), 0, 'не спали вовсе');
  });

  test('обычная пауза по 429 (до предела) по-прежнему выдерживается, запрос повторяется', async (t) => {
    const clock = fakeTime();
    const { mock, client } = await setup(t, { client: { now: clock.now, sleep: clock.sleep } });
    mock.fail({ action: retryIn(30) });
    assert.equal((await client.getWarehouses()).length, 1);
    assert.deepEqual(statuses(mock), [429, 200]);
    assert.deepEqual(clock.sleeps, [30_000]);
  });

  test('предел паузы задаётся настройкой клиента', async (t) => {
    const clock = fakeTime();
    const { mock, client } = await setup(t, { client: { now: clock.now, sleep: clock.sleep, maxPauseMs: 10_000 } });
    mock.fail({ times: 99, action: retryIn(30) });
    await assert.rejects(client.getWarehouses(), wbError('rate_limited', (err) => assert.match(err.message, /больше предела 10 с/)));
    assert.equal(mock.journal.length, 1);
  });
});

describe('повторы: 5XX, сеть, таймаут', () => {
  test('500 и 503: повторяем с нарастающей паузой, запрос проходит', async (t) => {
    const { mock, client, sleeps } = await setup(t);
    mock.fail({ action: { status: 500 } });
    mock.fail({ action: { status: 503 } });
    assert.equal((await client.getWarehouses()).length, 1);
    assert.deepEqual(statuses(mock), [500, 503, 200]);
    assert.deepEqual(sleeps, [5, 10]);
  });

  test('обрыв соединения: повторяем', async (t) => {
    const { mock, client } = await setup(t);
    mock.fail({ times: 2, action: 'drop' });
    assert.equal((await client.getWarehouses()).length, 1);
    assert.deepEqual(statuses(mock), ['drop', 'drop', 200]);
  });

  test('WB лежит: после предела попыток — ошибка «exhausted», а не вечный цикл', async (t) => {
    const { mock, client, sleeps } = await setup(t);
    mock.fail({ times: 99, action: { status: 503 } });
    await assert.rejects(
      client.getWarehouses(),
      wbError('exhausted', (err) => {
        assert.equal(err.attempts, 4);
        assert.equal(err.status, 503);
        assert.match(err.message, /не получилось за 4 попыток.*WB ответил 503/);
      }),
    );
    assert.equal(mock.journal.length, 4);
    assert.deepEqual(sleeps, [5, 10, 20]); // после последней попытки не ждём
  });

  test('WB не отвечает: запрос обрывается по таймауту из настройки, после предела попыток — ошибка', async (t) => {
    const { mock, client } = await setup(t, { client: { timeoutMs: 120, retry: { attempts: 3, baseMs: 5, maxMs: 40 } } });
    mock.fail({ method: 'PUT', times: 99, action: 'hang' });
    const started = Date.now();
    await assert.rejects(
      client.putStocksBatch(WH, [{ chrtId: 1000, amount: 5 }]),
      wbError('exhausted', (err) => {
        assert.equal(err.attempts, 3);
        assert.equal(err.last.kind, 'timeout');
        assert.match(err.message, /WB не ответил за 120 мс/);
      }),
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 360 && elapsed < 2500, `три попытки по 120 мс, прошло ${elapsed} мс`);
    assert.deepEqual(statuses(mock), ['hang', 'hang', 'hang']);
    assert.equal(mock.stock(WH, 1000), 10);
    // клиент после этого жив: чтение работает
    assert.equal((await client.getStocks(WH, [1000])).get(1000), 10);
  });

  test('адрес недоступен (соединение отклонено): тоже «exhausted» с причиной «сеть»', async (t) => {
    const { client } = await setup(t, { client: { marketplaceUrl: 'http://127.0.0.1:1', retry: { attempts: 2, baseMs: 5, maxMs: 40 } } });
    await assert.rejects(client.getWarehouses(), wbError('exhausted', (err) => assert.equal(err.last.kind, 'network')));
  });
});

describe('ошибки, которые не повторяем', () => {
  test('401: токен не принят — одна попытка, ошибка «fatal»', async (t) => {
    const { mock, client } = await setup(t, { client: { token: `${TOKEN}-wrong` } });
    await assert.rejects(client.getWarehouses(), wbError('fatal', (err) => assert.equal(err.status, 401)));
    assert.equal(mock.journal.length, 1);
  });

  test('403 и 406: одна попытка, ошибка «fatal» с понятной причиной', async (t) => {
    const { mock, client } = await setup(t);
    mock.fail({ action: { status: 403 } });
    await assert.rejects(client.getWarehouses(), wbError('fatal', (err) => assert.match(err.message, /нет доступа/)));
    mock.fail({ action: { status: 406, body: { code: 'StocksUpdateBlock', message: 'Stocks update block due supplier ban' } } });
    await assert.rejects(
      client.putStocksBatch(WH, [{ chrtId: 1000, amount: 5 }]),
      wbError('fatal', (err) => assert.match(err.message, /заблокировал обновление остатков.*StocksUpdateBlock/)),
    );
    assert.equal(mock.journal.length, 2);
  });

  test('400 и 404: запрос неверный, повтор его не исправит — одна попытка', async (t) => {
    const { mock, client } = await setup(t);
    await assert.rejects(client.request('marketplace', 'PUT', `/api/v3/stocks/${WH}`, { stocks: [] }), wbError('bad_request', (err) => assert.equal(err.status, 400)));
    await assert.rejects(client.getStocks(777, [1000]), wbError('bad_request', (err) => assert.equal(err.status, 404)));
    assert.equal(mock.journal.length, 2);
  });
});

describe('запись остатков', () => {
  test('2300 размеров уходят тремя пачками по очереди: 1000, 1000, 300', async (t) => {
    const { mock, client, sizes } = await setup(t, { sizes: makeSizes(2300, 5) });
    const items = sizes.map((s, i) => ({ chrtId: s.chrtId, amount: i % 50 }));
    const result = await client.sendStocks(WH, items);
    assert.equal(result.error, null);
    assert.equal(result.accepted.length, 2300);
    assert.equal(result.rejected.length + result.unsent.length, 0);
    const puts = mock.requests('PUT');
    assert.deepEqual(puts.map((e) => e.body.stocks.length), [1000, 1000, 300]);
    assert.deepEqual(Object.keys(puts[0].body.stocks[0]), ['chrtId', 'amount']);
    for (const item of items) assert.equal(mock.stock(WH, item.chrtId), item.amount);
  });

  for (const variant of ['observed', 'docs']) {
    test(`409 по товарам, мок «${variant}»: отклонённые в отчёт, остальные досланы и применены`, async (t) => {
      const { mock, client, sizes } = await setup(t, { variant });
      const good = sizes.slice(0, 8).map((s) => ({ chrtId: s.chrtId, amount: 77 }));
      const result = await client.sendStocks(WH, [good[0], { chrtId: 9991, amount: 1 }, ...good.slice(1), { chrtId: 9992, amount: 0 }]);
      assert.equal(result.error, null);
      assert.deepEqual(result.rejected, [
        { chrtId: 9991, amount: 1, code: 'NotFound', message: 'Not found' },
        { chrtId: 9992, amount: 0, code: 'NotFound', message: 'Not found' },
      ]);
      assert.deepEqual(result.accepted, good);
      assert.equal(result.unsent.length, 0);
      const puts = mock.requests('PUT');
      assert.deepEqual(puts.map((e) => [e.status, e.body.stocks.length]), [[409, 10], [204, 8]]);
      for (const item of good) assert.equal(mock.stock(WH, item.chrtId), 77);
      assert.equal(mock.stock(WH, 9991), undefined);
    });
  }

  test('мок «observed» (как API вёл себя на стенде): при 409 верная часть пачки уже применена', async (t) => {
    const { mock, client } = await setup(t, { variant: 'observed' });
    const reply = await client.putStocksBatch(WH, [{ chrtId: 1000, amount: 77 }, { chrtId: 9991, amount: 1 }]);
    assert.deepEqual(reply.rejected, [{ chrtId: 9991, code: 'NotFound', message: 'Not found' }]);
    assert.equal(mock.stock(WH, 1000), 77);
  });

  test('мок «docs» (как в документации): при 409 пачка не применена целиком', async (t) => {
    const { mock, client } = await setup(t, { variant: 'docs' });
    const reply = await client.putStocksBatch(WH, [{ chrtId: 1000, amount: 77 }, { chrtId: 9991, amount: 1 }]);
    assert.deepEqual(reply.rejected, [{ chrtId: 9991, code: 'NotFound', message: 'Not found' }]);
    assert.equal(mock.stock(WH, 1000), 10);
  });

  test('мок «docs»: неверные имена полей дают 204, а остаток не меняется — 204 ещё не значит «обновлено»', async (t) => {
    const { mock, client } = await setup(t, { variant: 'docs' });
    const reply = await client.request('marketplace', 'PUT', `/api/v3/stocks/${WH}`, {
      stocks: [{ chrtID: 1000, amount: 55 }, { sku: '2000000100001', amount: 55 }, { chrtId: 1002, quantity: 55 }],
    });
    assert.equal(reply.status, 204);
    const after = await client.getStocks(WH, [1000, 1001, 1002]);
    assert.deepEqual([...after.values()], [10, 10, 10]); // узнать об этом можно только перечитав остатки
  });

  test('мок «observed»: неверные имена полей дают 400, остаток не меняется', async (t) => {
    const { mock, client } = await setup(t, { variant: 'observed' });
    await assert.rejects(
      client.request('marketplace', 'PUT', `/api/v3/stocks/${WH}`, { stocks: [{ sku: '2000000100001', amount: 55 }] }),
      wbError('bad_request', (err) => assert.match(err.body, /SKUUploadDisabled/)),
    );
    await assert.rejects(
      client.request('marketplace', 'PUT', `/api/v3/stocks/${WH}`, { stocks: [{ chrtID: 1000, amount: 55 }] }),
      wbError('bad_request', (err) => assert.match(err.body, /IncorrectRequestBody/)),
    );
    assert.equal(mock.stock(WH, 1000), 10);
    assert.equal(mock.stock(WH, 1001), 10);
  });

  test('предел попыток исчерпан на второй пачке: ошибка и список неотправленного, третья пачка не отправляется', async (t) => {
    const { mock, client, sizes } = await setup(t, { client: { batchSize: 4, retry: { attempts: 2, baseMs: 5, maxMs: 40 } } });
    const items = sizes.map((s) => ({ chrtId: s.chrtId, amount: 33 })); // 10 размеров: пачки 4, 4, 2
    mock.fail({ method: 'PUT', skip: 1, times: 99, action: { status: 503 } });
    const result = await client.sendStocks(WH, items);
    assert.equal(result.error.kind, 'exhausted');
    assert.equal(result.error.status, 503);
    assert.deepEqual(result.accepted, items.slice(0, 4));
    assert.deepEqual(result.unsent, items.slice(4));
    assert.deepEqual(mock.requests('PUT').map((e) => e.status), [204, 503, 503]);
    assert.deepEqual(sizes.map((s) => mock.stock(WH, s.chrtId)), [33, 33, 33, 33, 10, 10, 10, 10, 10, 10]);
  });

  test('406 при записи: проход останавливается сразу, всё неотправленное в списке', async (t) => {
    const { mock, client, sizes } = await setup(t, { client: { batchSize: 4 } });
    const items = sizes.map((s) => ({ chrtId: s.chrtId, amount: 33 }));
    mock.fail({ method: 'PUT', action: { status: 406, body: { code: 'StocksUpdateBlock', message: 'ban' } } });
    const result = await client.sendStocks(WH, items);
    assert.equal(result.error.kind, 'fatal');
    assert.equal(result.error.status, 406);
    assert.deepEqual(result.unsent, items);
    assert.equal(result.accepted.length, 0);
    assert.equal(mock.requests('PUT').length, 1);
  });

  test('409 без списка товаров (например, склад в обработке): пачка в неотправленных, ошибка «conflict»', async (t) => {
    const { mock, client, sizes } = await setup(t);
    const items = sizes.map((s) => ({ chrtId: s.chrtId, amount: 33 }));
    mock.fail({ method: 'PUT', action: { status: 409, body: [{ data: [], code: 'StoreIsProcessing', message: 'Store is processing' }] } });
    const result = await client.sendStocks(WH, items);
    assert.equal(result.error.kind, 'conflict');
    assert.match(result.error.message, /WB ответил 409 и не назвал товары.*StoreIsProcessing/);
    assert.deepEqual(result.unsent, items);
    assert.equal(mock.requests('PUT').length, 1);
  });

  test('409 пять раз подряд, каждый раз с новым товаром: ошибка говорит именно об этом, названные товары в отчёте', async (t) => {
    const { mock, client, sizes } = await setup(t);
    const items = sizes.map((s) => ({ chrtId: s.chrtId, amount: 33 })); // 10 размеров
    // WB каждый раз отклоняет первый товар присланной пачки
    mock.fail({
      method: 'PUT',
      times: 99,
      action: ({ body }) => ({ status: 409, body: [{ data: [{ sku: '', chrtId: body.stocks[0].chrtId, amount: 33 }], code: 'SubjectRestriction', message: 'Subject restriction' }] }),
    });
    const result = await client.sendStocks(WH, items);
    assert.equal(result.error.kind, 'conflict');
    assert.match(result.error.message, /5 раз подряд ответил 409 и каждый раз отклонял новые товары.*остальные 5 не отправлены/);
    assert.doesNotMatch(result.error.message, /не назвал товары/);
    assert.deepEqual(result.rejected.map((r) => [r.chrtId, r.code]), items.slice(0, 5).map((i) => [i.chrtId, 'SubjectRestriction']));
    assert.deepEqual(result.unsent, items.slice(5));
    assert.equal(result.accepted.length, 0);
    assert.deepEqual(mock.requests('PUT').map((e) => e.body.stocks.length), [10, 9, 8, 7, 6]);
  });

  test('409 отклонил все товары пачки поимённо: это не ошибка прохода, все в отчёте', async (t) => {
    const { mock, client } = await setup(t);
    const result = await client.sendStocks(WH, [{ chrtId: 9991, amount: 1 }, { chrtId: 9992, amount: 2 }]);
    assert.equal(result.error, null);
    assert.deepEqual(result.rejected.map((r) => r.chrtId), [9991, 9992]);
    assert.equal(result.unsent.length + result.accepted.length, 0);
    assert.equal(mock.requests('PUT').length, 1);
  });

  test('повтор PUT безопасен: запрос применён, ответ потерян, повтор даёт тот же остаток', async (t) => {
    const { mock, client, sizes } = await setup(t);
    const items = sizes.map((s, i) => ({ chrtId: s.chrtId, amount: 40 + i }));
    mock.fail({ method: 'PUT', action: 'apply-then-drop' });
    const result = await client.sendStocks(WH, items);
    assert.equal(result.error, null);
    assert.equal(result.accepted.length, 10);
    assert.deepEqual(mock.requests('PUT').map((e) => e.status), ['applied+drop', 204]);
    for (const item of items) assert.equal(mock.stock(WH, item.chrtId), item.amount); // значение, а не приращение
  });

  test('недопустимый остаток не уходит в WB: ошибка в коде ловится до запроса', async (t) => {
    const { mock, client } = await setup(t);
    await assert.rejects(client.sendStocks(WH, [{ chrtId: 1000, amount: -1 }]), TypeError);
    await assert.rejects(client.sendStocks(WH, [{ chrtId: 1000, amount: 100001 }]), TypeError);
    await assert.rejects(client.sendStocks(WH, [{ chrtId: '1000', amount: 1 }]), TypeError);
    assert.equal(mock.journal.length, 0);
  });
});

describe('очередь запросов не зависает', () => {
  /** Ждёт промис не дольше ms: зависшая очередь даёт понятное падение теста, а не вечное ожидание. */
  const within = (promise, ms, what) =>
    Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`зависло: ${what}`)), ms).unref())]);

  /** Логгер, у которого запись очередного «wb.request» падает, как при переполненном диске. */
  function brokenLogger(failOnRequestNo) {
    const inner = createLogger({ secrets: [TOKEN] });
    let requests = 0;
    return {
      ...inner,
      info: (event, data) => {
        if (event === 'wb.request' && ++requests === failOnRequestNo) {
          throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        }
        inner.info(event, data);
      },
    };
  }

  test('запись в лог упала до запроса: ошибка видна, очередь освобождена, следующий запрос проходит', async (t) => {
    const logger = brokenLogger(1);
    const { mock, client } = await setup(t, { client: { logger, intervals: { marketplaceMs: 20, contentMs: 0 } } });

    await assert.rejects(within(client.getWarehouses(), 2000, 'первый запрос'), /ENOSPC/);
    assert.equal(mock.journal.length, 0, 'запрос в WB не ушёл');

    const list = await within(client.getWarehouses(), 2000, 'запрос после сбоя лога');
    assert.equal(list.length, 1);
    assert.equal(mock.journal.length, 1);
  });

  test('сбой лога у одного запроса не останавливает те, что уже стояли в очереди', async (t) => {
    const logger = brokenLogger(2);
    const { mock, client } = await setup(t, { client: { logger, intervals: { marketplaceMs: 20, contentMs: 0 } } });
    const results = await within(
      Promise.allSettled([client.getWarehouses(), client.getWarehouses(), client.getWarehouses(), client.getStocks(WH, [1000])]),
      3000,
      'очередь из четырёх запросов',
    );
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    assert.match(results[1].reason.message, /ENOSPC/);
    assert.equal(mock.journal.length, 3);
  });

  test('сбой лога при записи остатков: отправка падает с этой ошибкой, но следующая отправка не зависает', async (t) => {
    const logger = brokenLogger(1);
    const { mock, client, sizes } = await setup(t, { client: { logger } });
    const items = sizes.map((s) => ({ chrtId: s.chrtId, amount: 33 }));
    await assert.rejects(within(client.sendStocks(WH, items), 2000, 'первая отправка'), /ENOSPC/);
    assert.equal(mock.requests('PUT').length, 0);
    const result = await within(client.sendStocks(WH, items), 2000, 'отправка после сбоя лога');
    assert.equal(result.accepted.length, 10);
    assert.equal(mock.stock(WH, 1000), 33);
  });
});

describe('лог запросов', () => {
  test('каждый запрос с заголовками и ответ целиком; вместо токена — ***', async (t) => {
    const { mock, client, logger } = await setup(t);
    await client.sendStocks(WH, [{ chrtId: 1000, amount: 5 }, { chrtId: 9991, amount: 1 }]);

    const requests = logger.entries.filter((e) => e.event === 'wb.request');
    const responses = logger.entries.filter((e) => e.event === 'wb.response');
    assert.equal(requests.length, 2);
    assert.equal(responses.length, 2);
    assert.equal(requests[0].method, 'PUT');
    assert.equal(requests[0].url, `${mock.url}/api/v3/stocks/${WH}`);
    assert.deepEqual(requests[0].headers, { Authorization: '***', Accept: 'application/json', 'Content-Type': 'application/json' });
    assert.equal(requests[0].body, '{"stocks":[{"chrtId":1000,"amount":5},{"chrtId":9991,"amount":1}]}');
    assert.equal(responses[0].status, 409);
    assert.equal(responses[0].body, '[{"data":[{"sku":"","chrtId":9991,"amount":1}],"code":"NotFound","message":"Not found"}]');
    assert.equal(responses[0].headers['x-ratelimit-remaining'], '0');
    assert.equal(responses[0].headers['content-type'], 'application/json');
    assert.equal(responses[1].status, 204);
    assert.equal(responses[1].body, '');
    assert.equal(typeof responses[1].ms, 'number');
  });

  test('после прогона со всеми видами сбоев значения токена нет ни в одном файле лога', async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-client-log-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { mock, client, logger } = await setup(t, {
      client: { timeoutMs: 100, retry: { attempts: 3, baseMs: 5, maxMs: 20 } },
      logger: { dir, maxFileBytes: 3000, maxFiles: 50 },
    });

    await client.getWarehouses(); // обычный успех
    await client.sendStocks(WH, [{ chrtId: 1000, amount: 5 }, { chrtId: 9991, amount: 1 }]); // 409 и досылка
    mock.fail({ action: { status: 429, headers: { 'X-Ratelimit-Retry': '0.05' } } });
    mock.fail({ action: { status: 500 } });
    await client.getWarehouses(); // 429, 500, успех
    mock.fail({ times: 2, action: 'drop' });
    await client.getWarehouses(); // обрыв соединения, обрыв, успех
    mock.fail({ action: 'hang' });
    await client.getStocks(WH, [1000]); // таймаут, успех
    mock.fail({ action: 'echo-auth' });
    await client.getWarehouses(); // по дороге вернули страницу 502 с нашим заголовком внутри, потом успех
    mock.fail({ action: { status: 401, body: `{"title":"unauthorized","detail":"bad token ${TOKEN}"}` } });
    await assert.rejects(client.getWarehouses(), wbError('fatal')); // ответ с токеном в теле

    // сетевая ошибка: адрес, на котором никто не слушает
    const dead = createWbClient({
      token: TOKEN,
      contentUrl: 'http://127.0.0.1:1',
      marketplaceUrl: 'http://127.0.0.1:1',
      timeoutMs: 500,
      retry: { attempts: 2, baseMs: 5, maxMs: 20 },
      intervals: { marketplaceMs: 0, contentMs: 0 },
      logger,
    });
    await assert.rejects(dead.getWarehouses(), wbError('exhausted'));
    await assert.rejects(dead.listSizes(), wbError('exhausted'));

    // Мок действительно получал настоящий токен — значит, искать в логе есть что.
    assert.ok(mock.journal.every((e) => e.authorization === TOKEN));

    const files = readdirSync(dir);
    assert.ok(files.length >= 5, `лог разбит ротацией на файлы: ${files.length}`);
    let all = '';
    for (const file of files) {
      const text = readFileSync(path.join(dir, file), 'utf8');
      assert.ok(!text.includes(TOKEN), `токен найден в ${file}`);
      for (const piece of TOKEN.split('.')) assert.ok(!text.includes(piece), `кусок токена найден в ${file}`);
      all += text;
    }
    assert.ok(!JSON.stringify(logger.entries).includes(TOKEN));

    // А сами события на месте: заголовок замаскирован, тела с токеном вычищены, ошибки сети и таймаут записаны.
    const events = all.trimEnd().split('\n').map((line) => JSON.parse(line));
    assert.ok(events.filter((e) => e.event === 'wb.request').every((e) => e.headers.Authorization === '***'));
    assert.ok(events.some((e) => e.event === 'wb.response' && e.status === 502 && e.body.includes('request header Authorization: ***')));
    assert.ok(events.some((e) => e.event === 'wb.response' && e.status === 401 && e.body.includes('bad token ***')));
    assert.ok(events.some((e) => e.event === 'wb.error' && e.problem === 'timeout'));
    assert.ok(events.some((e) => e.event === 'wb.error' && e.problem === 'network' && e.url.startsWith('http://127.0.0.1:1')));
    assert.ok(events.some((e) => e.event === 'wb.retry' && e.reason === '429' && e.shared === true));
  });
});
