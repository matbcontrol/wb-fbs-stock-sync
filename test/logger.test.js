import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MEMORY_STRING_LIMIT, createLogger, errorInfo, maskSecrets } from '../src/logger.js';

const SECRET = ['секретный', 'токен', '12345'].join('-');

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('лог: значение токена заменяется на *** везде, где встретилось', () => {
  assert.equal(maskSecrets(`a ${SECRET} b ${SECRET}`, [SECRET]), 'a *** b ***');
  assert.equal(maskSecrets('ничего секретного', [SECRET]), 'ничего секретного');
  assert.equal(maskSecrets('abc', ['abc']), 'abc'); // слишком короткое «секретом» не считаем
  assert.equal(maskSecrets('x', [undefined, '']), 'x');
});

test('лог: строка JSON на событие, секрет вычищен из заголовков, адреса, тела и текста ошибки', (t) => {
  const dir = tempDir(t);
  const logger = createLogger({ dir, secrets: [SECRET], now: () => new Date('2026-12-06T00:00:00Z') });
  logger.info('wb.request', { url: `https://x.test/?key=${SECRET}`, headers: { Authorization: SECRET }, body: `{"t":"${SECRET}"}` });
  logger.error('wb.error', { error: errorInfo(new Error(`bad ${SECRET}`, { cause: new Error(`inner ${SECRET}`) })) });

  const text = readFileSync(path.join(dir, 'wb-sync.log'), 'utf8');
  assert.ok(!text.includes(SECRET));
  const lines = text.trimEnd().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], {
    ts: '2026-12-06T00:00:00.000Z',
    level: 'info',
    event: 'wb.request',
    url: 'https://x.test/?key=***',
    headers: { Authorization: '***' },
    body: '{"t":"***"}',
  });
  assert.equal(lines[1].error.message, 'bad ***');
  assert.equal(lines[1].error.cause.message, 'inner ***');
  assert.ok(!JSON.stringify(logger.entries).includes(SECRET));
});

test('лог: ротация по размеру, старые файлы удаляются', (t) => {
  const dir = tempDir(t);
  const logger = createLogger({ dir, maxFileBytes: 1000, maxFiles: 3 });
  for (let i = 0; i < 60; i++) logger.info('tick', { i, pad: 'x'.repeat(100) });

  const files = readdirSync(dir).sort();
  assert.deepEqual(files, ['wb-sync.1.log', 'wb-sync.2.log', 'wb-sync.log']);
  for (const f of files) assert.ok(readFileSync(path.join(dir, f)).length <= 1000, f);
  // самые свежие записи — в текущем файле, предыдущие — в .1
  const last = readFileSync(path.join(dir, 'wb-sync.log'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l).i);
  const prev = readFileSync(path.join(dir, 'wb-sync.1.log'), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l).i);
  assert.equal(last[last.length - 1], 59);
  assert.equal(prev[prev.length - 1] + 1, last[0]);
});

test('лог: дописывает в существующий файл и учитывает его размер', (t) => {
  const dir = tempDir(t);
  createLogger({ dir, maxFileBytes: 400 }).info('first', { pad: 'x'.repeat(200) });
  const second = createLogger({ dir, maxFileBytes: 400 });
  second.info('second', { pad: 'x'.repeat(200) });
  assert.deepEqual(readdirSync(dir).sort(), ['wb-sync.1.log', 'wb-sync.log']);
});

test('лог: в памяти длинные тела обрезаны, в файле записаны целиком', (t) => {
  const dir = tempDir(t);
  const logger = createLogger({ dir });
  const body = JSON.stringify({ stocks: Array.from({ length: 1000 }, (_, i) => ({ chrtId: 100000 + i, amount: i })) });
  logger.info('wb.request', { method: 'PUT', body, headers: { 'Content-Type': 'application/json' } });
  logger.info('wb.response', { status: 204, body: '' });

  // файл: тело целиком
  const inFile = JSON.parse(readFileSync(path.join(dir, 'wb-sync.log'), 'utf8').split('\n')[0]);
  assert.equal(inFile.body, body);
  assert.ok(body.length > 30000);

  // память: начало тела и пометка, сколько обрезано; короткие поля не тронуты
  const inMemory = logger.entries[0];
  assert.ok(inMemory.body.startsWith(body.slice(0, MEMORY_STRING_LIMIT)));
  assert.match(inMemory.body, /… \(ещё \d+ симв\., целиком в файле лога\)$/);
  assert.ok(inMemory.body.length < MEMORY_STRING_LIMIT + 100);
  assert.equal(inMemory.method, 'PUT');
  assert.deepEqual(inMemory.headers, { 'Content-Type': 'application/json' });
  assert.equal(logger.entries[1].body, '');
  // 500 записей с такими телами заняли бы в памяти десятки мегабайт; теперь — сотни килобайт
  assert.ok(JSON.stringify(logger.entries).length < 2000);
});

test('лог: без папки пишет только в память', () => {
  const logger = createLogger({ secrets: [SECRET] });
  logger.warn('x', { v: SECRET });
  assert.equal(logger.file, null);
  assert.equal(logger.entries.length, 1);
  assert.equal(logger.entries[0].v, '***');
  assert.equal(logger.entries[0].level, 'warn');
});
