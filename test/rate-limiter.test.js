import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RateLimiter } from '../src/rateLimiter.js';
import { backoffDelay } from '../src/wbClient.js';

/** Подставные часы: sleep не ждёт по-настоящему, а переводит время. */
function fakeClock() {
  const clock = {
    t: 0,
    sleeps: [],
    now: () => clock.t,
    sleep: async (ms) => {
      clock.sleeps.push(ms);
      clock.t += ms;
    },
  };
  return clock;
}

test('ограничитель: запросы идут по очереди, не чаще одного за интервал', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  const times = [];
  const order = [];
  await Promise.all(
    [1, 2, 3, 4].map((n) =>
      limiter.acquire().then((release) => {
        times.push(clock.now());
        order.push(n);
        release();
      }),
    ),
  );
  assert.deepEqual(times, [0, 1000, 2000, 3000]);
  assert.deepEqual(order, [1, 2, 3, 4]);
});

test('ограничитель: если между запросами и так прошло больше интервала, не ждём', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  (await limiter.acquire())();
  clock.t += 5000;
  (await limiter.acquire())();
  assert.deepEqual(clock.sleeps, []);
});

test('ограничитель: пауза после 429 общая — её ждут все следующие запросы', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  (await limiter.acquire())(); // t=0, этот запрос получил 429
  limiter.pauseFor(7000);
  const times = [];
  await Promise.all(
    [limiter.acquire(), limiter.acquire(), limiter.acquire()].map((p) =>
      p.then((release) => {
        times.push(clock.now());
        release();
      }),
    ),
  );
  assert.deepEqual(times, [7000, 8000, 9000]); // без общей паузы было бы 1000, 2000, 3000
});

test('ограничитель: пауза, пришедшая пока запрос уже ждал своей очереди, тоже действует', async () => {
  const clock = fakeClock();
  let limiter;
  let first = true;
  const sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.t += ms;
    if (first) {
      first = false;
      limiter.pauseFor(5000); // пока ждали интервал, другой запрос получил 429
    }
  };
  limiter = new RateLimiter({ intervalMs: 1000, now: clock.now, sleep });
  (await limiter.acquire())();
  (await limiter.acquire())();
  assert.equal(clock.now(), 6000); // 1000 интервала + 5000 общей паузы
  assert.deepEqual(clock.sleeps, [1000, 5000]);
});

test('ограничитель: короткая пауза не укорачивает длинную', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ intervalMs: 0, now: clock.now, sleep: clock.sleep });
  limiter.pauseFor(3000);
  limiter.pauseFor(1000);
  (await limiter.acquire())();
  assert.equal(clock.now(), 3000);
});

test('ограничитель: интервал отсчитывается от конца запроса — медленный запрос отодвигает следующий', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ intervalMs: 1000, now: clock.now, sleep: clock.sleep });
  const starts = [];
  const request = async (durationMs) => {
    const release = await limiter.acquire();
    starts.push(clock.now());
    clock.t += durationMs; // запрос идёт
    release();
  };
  await request(700); // начался в 0, закончился в 700
  await request(100); // раньше 1700 начинать нельзя: WB отсчитал бы меньше секунды
  await request(0);
  assert.deepEqual(starts, [0, 1700, 2800]);
});

test('ограничитель: следующий запрос не начинается, пока предыдущий не завершился', async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ intervalMs: 0, now: clock.now, sleep: clock.sleep });
  const events = [];
  const first = await limiter.acquire();
  events.push('первый начат');
  const second = limiter.acquire().then((release) => {
    events.push('второй начат');
    release();
  });
  await new Promise((resolve) => setTimeout(resolve, 20)); // первый «в полёте»: второй ждёт, хотя интервал нулевой
  assert.deepEqual(events, ['первый начат']);
  events.push('первый завершён');
  first();
  first(); // повторный вызов release ничего не ломает
  await second;
  assert.deepEqual(events, ['первый начат', 'первый завершён', 'второй начат']);
});

test('повторы: пауза растёт вдвое и упирается в предел', () => {
  const noJitter = () => 0;
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7].map((a) => backoffDelay(a, 1000, 30000, noJitter)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000],
  );
  assert.equal(backoffDelay(1, 1000, 30000, () => 1), 1200); // случайная добавка до 20%
  assert.equal(backoffDelay(6, 1000, 30000, () => 1), 30000); // но не больше предела
});
