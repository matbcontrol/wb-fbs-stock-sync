// Показ на моке одной командой проходит до конца: мок, сервис отдельным процессом, один проход по обоим складам.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { manifest } from '../mock/fixtures.js';

const root = fileURLToPath(new URL('..', import.meta.url));

test('показ на моке (node mock/demo.js --once): оба склада применены, задания вычтены, коды маркировки приложены', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-demo-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const { code, stdout, stderr } = await new Promise((resolve) => {
    execFile(process.execPath, [path.join(root, 'mock', 'demo.js'), '--once', '--mock-port=0', `--dir=${dir}`], { cwd: root, timeout: 60_000 }, (error, out, err) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: out, stderr: err });
    });
  });
  assert.equal(code, 0, stdout + stderr);
  assert.equal(stderr, '');
  const { main, second } = manifest.warehouses;
  assert.ok(stdout.includes(`=== Склад «${main.name}» (${main.id}) ===`));
  assert.ok(stdout.includes(`=== Склад «${second.name}» (${second.id}) ===`));
  assert.equal(stdout.match(/^ГОТОВО: всё применено и подтверждено/gm)?.length, 2, stdout);
  // запас по умолчанию захватывает и задание, созданное за секунды до выгрузки
  const O = manifest.orders;
  assert.ok(stdout.includes(`): ${O.main.counted + 1}, размеров с заданиями: ${O.main.sizes + 1};`), stdout);
  assert.ok(stdout.includes(`): ${O.second.counted}, размеров с заданиями: ${O.second.sizes};`), stdout);
  const withCode = manifest.marking.orders.filter((o) => o.hasCode).length;
  assert.ok(stdout.includes(`маркированных заданий: ${manifest.marking.orders.length}; код приложен: ${withCode}; нет кода маркировки: ${manifest.marking.orders.length - withCode};`), stdout);
  assert.deepEqual(readdirSync(dir).sort(), ['exchange', 'logs', 'state']);
});
