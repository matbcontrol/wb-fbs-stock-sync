// Демо-данные: генератор воспроизводим, сохранённые файлы совпадают с тем, что он выдаёт.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { manifest } from '../mock/fixtures.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const fixtures = path.join(root, 'test', 'fixtures');

test('генератор демо-данных: повторный запуск даёт те же файлы байт в байт', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-demo-data-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const result = await new Promise((resolve) => {
    execFile(process.execPath, [path.join(root, 'scripts', 'make-demo-data.js'), dir], { cwd: root, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stderr });
    });
  });
  assert.equal(result.code, 0, result.stderr);
  const names = readdirSync(fixtures).sort();
  assert.deepEqual(readdirSync(dir).sort(), names);
  assert.deepEqual(names, [...Object.values(manifest.files), 'manifest.json'].sort());
  for (const name of names) {
    assert.ok(readFileSync(path.join(dir, name)).equals(readFileSync(path.join(fixtures, name))), `${name} отличается от сохранённого`);
  }
});

test('манифест описывает посаженные случаи: каждому виду есть пример', () => {
  const C = manifest.cases;
  for (const key of ['twoBarcodes', 'twoBarcodesOneZero', 'notNumber', 'empty', 'fractional', 'twoBarcodesOneInvalid', 'duplicateConflict', 'unknownBarcode']) {
    assert.ok(C[key], `нет случая ${key}`);
  }
  assert.ok(C.negative.length > 0 && C.duplicateSame.length > 0 && C.notInFileChrtIds.length > 0);
  assert.ok(manifest.counts.zeroInFile > 0);
  const O = manifest.orders.main;
  assert.ok(O.beforeExport > 0 && O.afterExport > 0 && O.cancelled > 0 && O.deducted.length > 0);
  assert.deepEqual(manifest.marking.orders.map((o) => o.hasCode).sort(), [false, true, true]);
});
