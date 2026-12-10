import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileCode, readSource } from '../src/source.js';

// Время в тестах подставное: «сейчас» — 06.12.2026 12:00 UTC, время изменения файла ставим относительно него.
const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const MIN = 60_000;

function makeFile(t, content, ageMs) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'stocks.csv');
  writeFileSync(file, content);
  const mtime = new Date(NOW - ageMs);
  utimesSync(file, mtime, mtime);
  return file;
}

const base = { staleAfterMs: 60 * MIN, settleMs: 2000, now: () => NOW, sleep: async () => {} };

test('файл: свежий и устоявшийся читается, у него есть код', async (t) => {
  const file = makeFile(t, 'баркод;остаток\r\n2000000000011;5\r\n', 5 * MIN);
  const source = await readSource({ ...base, file });
  assert.equal(source.status, 'ok');
  assert.equal(source.buffer.toString('utf8'), 'баркод;остаток\r\n2000000000011;5\r\n');
  assert.equal(source.ageMs, 5 * MIN);
  assert.match(source.code, /^[0-9a-f]{8}$/);
  assert.equal(source.code, fileCode(source.buffer));
});

test('файл: код зависит только от содержимого', (t) => {
  assert.equal(fileCode(Buffer.from('a;1\n')), fileCode(Buffer.from('a;1\n')));
  assert.notEqual(fileCode(Buffer.from('a;1\n')), fileCode(Buffer.from('a;2\n')));
});

test('файл: не обновлялся больше часа — устарел; ровно час — ещё нет', async (t) => {
  const old = makeFile(t, 'x', 61 * MIN);
  assert.equal((await readSource({ ...base, file: old })).status, 'stale');
  const edge = makeFile(t, 'x', 60 * MIN);
  assert.equal((await readSource({ ...base, file: edge })).status, 'ok');
  const days = makeFile(t, 'x', 2 * 24 * 60 * MIN); // выгрузка двухдневной давности
  const source = await readSource({ ...base, file: days });
  assert.equal(source.status, 'stale');
  assert.equal(source.ageMs, 2 * 24 * 60 * MIN);
});

test('файл: порог устаревания берётся из настройки', async (t) => {
  const file = makeFile(t, 'x', 20 * MIN);
  assert.equal((await readSource({ ...base, file, staleAfterMs: 10 * MIN })).status, 'stale');
  assert.equal((await readSource({ ...base, file, staleAfterMs: 30 * MIN })).status, 'ok');
});

test('файл: нет файла или вместо него папка', async (t) => {
  const file = makeFile(t, 'x', MIN);
  assert.deepEqual(await readSource({ ...base, file: `${file}.нет` }), { status: 'missing' });
  assert.deepEqual(await readSource({ ...base, file: path.dirname(file) }), { status: 'missing' });
});

test('файл: изменён только что — ждём, пока устоится, и только потом читаем', async (t) => {
  const file = makeFile(t, 'баркод;остаток\r\n', 500); // изменён полсекунды назад
  let clock = NOW;
  const sleeps = [];
  const source = await readSource({
    ...base,
    file,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  assert.equal(source.status, 'ok');
  assert.deepEqual(sleeps, [1500]); // до 2 секунд покоя не хватало полутора
});

test('файл: меняется всё время, пока мы ждём, — проход пропускается', async (t) => {
  const file = makeFile(t, 'x', 0);
  let clock = NOW;
  const source = await readSource({
    ...base,
    file,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      const mtime = new Date(clock); // складская программа снова дописала файл
      utimesSync(file, mtime, mtime);
    },
  });
  assert.deepEqual(source, { status: 'busy', reason: 'файл выгрузки сейчас меняется' });
});

for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
  test(`файл: складская программа держит файл открытым (${code}) — это «файл занят», а не падение`, async (t) => {
    const file = makeFile(t, 'баркод;остаток\r\n2000000000011;5\r\n', 5 * MIN);
    const { stat } = await import('node:fs/promises');
    let attempts = 0;
    const sleeps = [];
    const locked = () => {
      attempts++;
      throw Object.assign(new Error(`${code}: resource busy or locked, open '${file}'`), { code });
    };
    const source = await readSource({ ...base, file, fs: { stat, readFile: async () => locked() }, sleep: async (ms) => void sleeps.push(ms) });
    assert.deepEqual(source, { status: 'busy', reason: `файл выгрузки занят другой программой (${code})` });
    assert.equal(attempts, 6, 'пробовали несколько раз, с паузами');
    assert.deepEqual(sleeps, [2000, 2000, 2000, 2000, 2000, 2000]);
  });
}

test('файл: был занят, потом освободился — читается с повторной попытки', async (t) => {
  const file = makeFile(t, 'баркод;остаток\r\n2000000000011;5\r\n', 5 * MIN);
  const { stat, readFile } = await import('node:fs/promises');
  let reads = 0;
  const fs = {
    stat,
    readFile: async (f) => {
      if (++reads <= 2) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return readFile(f);
    },
  };
  const source = await readSource({ ...base, file, fs });
  assert.equal(source.status, 'ok');
  assert.equal(reads, 3);
});

test('файл: занят уже на проверке существования (stat) — тоже «файл занят»', async (t) => {
  const file = makeFile(t, 'x', 5 * MIN);
  const { readFile } = await import('node:fs/promises');
  const fs = { readFile, stat: async () => { throw Object.assign(new Error('EPERM: operation not permitted, stat'), { code: 'EPERM' }); } };
  assert.equal((await readSource({ ...base, file, fs })).status, 'busy');
});

test('файл: прочая ошибка чтения не маскируется под «занят»', async (t) => {
  const file = makeFile(t, 'x', 5 * MIN);
  const { stat } = await import('node:fs/promises');
  const fs = { stat, readFile: async () => { throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }); } };
  await assert.rejects(readSource({ ...base, file, fs }), /EIO/);
});

test('файл: изменился, пока мы его читали, — читаем заново', async (t) => {
  const file = makeFile(t, 'полный файл\r\n', 5 * MIN);
  const { stat, readFile } = await import('node:fs/promises');
  let reads = 0;
  const fs = {
    stat,
    readFile: async (f) => {
      reads++;
      if (reads === 1) return Buffer.from('полный фа'); // успели прочитать только начало
      return readFile(f);
    },
  };
  const source = await readSource({ ...base, file, fs });
  assert.equal(source.status, 'ok');
  assert.equal(reads, 2);
  assert.equal(source.buffer.toString('utf8'), 'полный файл\r\n');
});

test('файл: время изменения заметно в будущем (сбитые часы) — не «свежий» и не подвешивает проход (находка ревью)', async (t) => {
  // Раньше такой файл считался свежим с возрастом 0, пока часы не догонят его время.
  const file = makeFile(t, 'x', -24 * 60 * MIN);
  const sleeps = [];
  const source = await readSource({ ...base, file, sleep: async (ms) => void sleeps.push(ms) });
  assert.equal(source.status, 'future');
  assert.equal(source.aheadMs, 24 * 60 * MIN);
  assert.deepEqual(sleeps, [], 'ждать нечего: ответ сразу');
  assert.equal(source.buffer, undefined, 'содержимое не отдаётся: применять его нельзя');
  // граница: 5 минут ещё расхождение часов, больше — уже тревога
  assert.equal((await readSource({ ...base, file: makeFile(t, 'x', -5 * MIN - 1000), sleep: async () => {} })).status, 'future');
  assert.equal((await readSource({ ...base, file: makeFile(t, 'x', -5 * MIN), sleep: async () => {} })).status, 'ok');
});

test('файл: часы расходятся на пару минут — покой проверяется по самому файлу, а не по времени', async (t) => {
  const file = makeFile(t, 'баркод;остаток\r\n', -2 * MIN);
  const sleeps = [];
  const quiet = await readSource({ ...base, file, sleep: async (ms) => void sleeps.push(ms) });
  assert.equal(quiet.status, 'ok');
  assert.equal(quiet.ageMs, 0);
  assert.deepEqual(sleeps, [2000], 'подождали settleMs и убедились, что файл не меняется');

  // а если за это время файл дописали — он ещё пишется
  let bump = 0;
  const writing = await readSource({
    ...base,
    file,
    sleep: async () => {
      const mtime = new Date(NOW + 2 * MIN + ++bump * 1000);
      utimesSync(file, mtime, mtime);
    },
  });
  assert.equal(writing.status, 'busy');
});
