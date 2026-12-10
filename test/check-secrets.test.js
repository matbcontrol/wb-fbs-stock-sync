import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSecrets, isForbiddenPath, tokenFromEnvText } from '../scripts/check-secrets.js';

// Поддельный токен собираем из кусков, чтобы сам тест проходил проверку секретов.
const fakeJwt = ['eyJ' + 'hbGciOiJFUzI1NiJ9', 'eyJ' + 'zaWQiOiJ0ZXN0In0', 'c2lnbmF0dXJl' + 'X3Rlc3Q'].join('.');

test('проверка секретов: находит токен из настроек и не возвращает его значение', () => {
  const token = 'plain-secret-value-123';
  const hits = findSecrets(`строка 1\nAuthorization: ${token}\nстрока 3`, token);
  assert.deepEqual(hits, [{ line: 2, kind: 'токен из настроек' }]);
  assert.ok(!JSON.stringify(hits).includes(token));
});

test('проверка секретов: находит строку, похожую на JWT, даже без .env', () => {
  const hits = findSecrets(`a\nb\nWB_TOKEN=${fakeJwt}\n`);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].line, 3);
  assert.ok(!JSON.stringify(hits).includes(fakeJwt));
});

test('проверка секретов: обычный текст и пустой токен не дают срабатываний', () => {
  assert.deepEqual(findSecrets('WB_TOKEN=\nAuthorization: ***\nбаркод;остаток\n4600000000017;139\n', ''), []);
  // короткое значение токена не ищем: иначе сработает на любой строке
  assert.deepEqual(findSecrets('abc abc abc', 'abc'), []);
});

test('проверка секретов: .env, логи и состояние коммитить нельзя, .env.example можно', () => {
  for (const p of ['.env', '.env.local', 'sub/.env', 'logs/wb.log', 'state/last.json', 'sub\\.env']) {
    assert.equal(isForbiddenPath(p), true, p);
  }
  for (const p of ['.env.example', 'src/env.js', 'README.md', 'exchange/stocks.csv', 'test/fixtures/logs.txt']) {
    assert.equal(isForbiddenPath(p), false, p);
  }
});

test('проверка секретов: читает WB_TOKEN из текста .env', () => {
  assert.equal(tokenFromEnvText('# комментарий\r\nWB_TOKEN=abc.def\r\nWB_CONTENT_API=https://x\r\n'), 'abc.def');
  assert.equal(tokenFromEnvText('WB_TOKEN="в кавычках"\n'), 'в кавычках');
  assert.equal(tokenFromEnvText('WB_CONTENT_API=https://x\n'), '');
});
