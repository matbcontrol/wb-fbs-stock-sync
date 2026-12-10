import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScheduler } from '../src/scheduler.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('планировщик: пока проход идёт, следующий тик пропускается, а не встаёт в очередь', async () => {
  let finishPass;
  let started = 0;
  const skips = [];
  const scheduler = createScheduler({
    intervalMs: 1000,
    task: () => {
      started++;
      return new Promise((resolve) => {
        finishPass = resolve;
      });
    },
    onSkip: (n) => skips.push(n),
  });

  assert.equal(scheduler.tick(), true); // первый проход начат
  await sleep(5);
  assert.equal(scheduler.tick(), false); // проход ещё идёт
  assert.equal(scheduler.tick(), false);
  assert.equal(scheduler.tick(), false);
  assert.equal(started, 1);
  assert.deepEqual(skips, [1, 2, 3]);
  assert.equal(scheduler.busy, true);

  finishPass();
  await sleep(5);
  assert.equal(scheduler.busy, false);
  // Пропущенные тики не «догоняются»: после конца прохода новых запусков нет, пока не придёт следующий тик
  assert.equal(started, 1);
  assert.equal(scheduler.tick(), true);
  assert.equal(started, 2);
  finishPass();
  await scheduler.stop();
  assert.deepEqual(scheduler.stats, { started: 2, finished: 2, skipped: 3 });
});

test('планировщик: проход длиннее интервала — два прохода одновременно не идут никогда', async () => {
  let active = 0;
  let maxActive = 0;
  const scheduler = createScheduler({
    intervalMs: 20,
    task: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await sleep(70); // проход втрое длиннее интервала
      active--;
    },
  });
  scheduler.start();
  await sleep(330);
  await scheduler.stop();
  assert.equal(maxActive, 1);
  // Точные числа зависят от загрузки машины (таймеры опаздывают), поэтому границы широкие:
  // раньше срока таймер не срабатывает, значит, проходов не больше пяти; хотя бы один тик пришёлся на идущий проход.
  assert.ok(scheduler.stats.started >= 2 && scheduler.stats.started <= 5, `проходов: ${scheduler.stats.started}`);
  assert.ok(scheduler.stats.skipped >= 1, `пропущено тиков: ${scheduler.stats.skipped}`);
  assert.equal(scheduler.stats.started, scheduler.stats.finished, 'остановка дождалась текущего прохода');
});

test('планировщик: упавший проход не останавливает следующие', async () => {
  const errors = [];
  let runs = 0;
  const scheduler = createScheduler({
    intervalMs: 1000,
    task: async () => {
      runs++;
      if (runs === 1) throw new Error('проход упал');
    },
    onError: (err) => errors.push(err.message),
  });
  scheduler.tick();
  await sleep(5);
  assert.deepEqual(errors, ['проход упал']);
  assert.equal(scheduler.tick(), true);
  await scheduler.stop();
  assert.equal(runs, 2);
});

test('планировщик: после остановки тики по таймеру не приходят', async () => {
  let runs = 0;
  const scheduler = createScheduler({ intervalMs: 10, task: async () => void runs++ });
  scheduler.start();
  await sleep(35);
  await scheduler.stop();
  const atStop = runs;
  await sleep(40);
  assert.equal(runs, atStop);
  assert.ok(atStop >= 2);
});
