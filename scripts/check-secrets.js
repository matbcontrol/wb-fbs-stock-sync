#!/usr/bin/env node
// Проверка перед коммитом: в индексе git не должно быть токена WB и секретных файлов.
// Значение токена никогда не печатается: только файл и номер строки.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Токен WB — это JWT: три куска base64url через точку, первый начинается с eyJ.
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

/** Файлы, которым не место в git: .env (кроме .env.example), логи, состояние. */
export function isForbiddenPath(file) {
  const p = file.replaceAll('\\', '/');
  const name = p.split('/').pop();
  if (name === '.env') return true;
  if (name.startsWith('.env.') && name !== '.env.example') return true;
  return p.startsWith('logs/') || p.startsWith('state/');
}

/** Ищет в тексте токен. Возвращает номера строк и причину, но не само значение. */
export function findSecrets(text, token = '') {
  const found = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (token.length >= 8 && lines[i].includes(token)) {
      found.push({ line: i + 1, kind: 'токен из настроек' });
    } else if (JWT_RE.test(lines[i])) {
      found.push({ line: i + 1, kind: 'строка, похожая на токен (JWT)' });
    }
  }
  return found;
}

/** Достаёт WB_TOKEN из текста .env. */
export function tokenFromEnvText(text) {
  for (const raw of text.split(/\r?\n/)) {
    const m = /^\s*WB_TOKEN\s*=\s*(.*?)\s*$/.exec(raw);
    if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2');
  }
  return '';
}

function git(args) {
  return execFileSync('git', args, { maxBuffer: 256 * 1024 * 1024 });
}

function main() {
  let token = process.env.WB_TOKEN || '';
  if (!token && existsSync('.env')) token = tokenFromEnvText(readFileSync('.env', 'utf8'));

  const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])
    .toString('utf8')
    .split('\0')
    .filter(Boolean);

  const problems = [];
  for (const file of staged) {
    if (isForbiddenPath(file)) {
      problems.push(`${file}: этот файл нельзя коммитить (секреты, логи или состояние)`);
      continue;
    }
    const text = git(['show', `:${file}`]).toString('utf8');
    for (const hit of findSecrets(text, token)) {
      problems.push(`${file}:${hit.line}: ${hit.kind} (значение не показываю)`);
    }
  }

  if (problems.length > 0) {
    console.error('Коммит остановлен, проверка секретов:');
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
  }
  console.log(`Проверка секретов: файлов ${staged.length}, токена нет.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
