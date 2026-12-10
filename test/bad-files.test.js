// Файлы не того формата. Во всех этих случаях на WB ничего уйти не должно:
// после разбора и правил список «что должно стоять на WB» пуст.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { manifest, sampleCsv as sample, sampleSizes } from '../mock/fixtures.js';
import { IssueType, parseStocksCsv } from '../src/csv.js';
import { buildDesired } from '../src/rules.js';

const sampleText = sample.toString('utf8');
const dataLines = sampleText.split('\r\n').slice(1).filter(Boolean); // строки «баркод;остаток»
const ROWS = manifest.counts.rows;

/** Разбирает файл и проверяет, что отправлять нечего. Возвращает результат разбора. */
function nothingGoesToWb(input) {
  const parsed = parseStocksCsv(input);
  const result = buildDesired(parsed, sampleSizes);
  assert.equal(parsed.barcodes.size, 0, 'ни один баркод не принят');
  assert.equal(result.desired.size, 0, 'на WB ничего не уходит');
  assert.equal(result.sizesNotInFile.length + result.skippedSizes.length, sampleSizes.length);
  return parsed;
}

function rejectedWholeFile(input, reasonPattern) {
  const parsed = nothingGoesToWb(input);
  assert.match(parsed.fileError ?? '', reasonPattern);
  assert.equal(parsed.issues.length, 1);
  assert.equal(parsed.issues[0].type, IssueType.FILE_ERROR);
  assert.match(parsed.issues[0].message, /^файл не разобран: .*на WB из него ничего не отправляем$/);
  return parsed;
}

test('контроль: сама демо-выгрузка даёт размеры к отправке', () => {
  assert.equal(dataLines.length, ROWS);
  assert.equal(buildDesired(parseStocksCsv(sample), sampleSizes).desired.size, manifest.counts.desired);
});

describe('колонки переставлены («остаток;баркод»)', () => {
  const swapped = dataLines.map((l) => l.split(';').reverse().join(';'));

  test('с заголовком: файл отклонён целиком, причина названа', () => {
    rejectedWholeFile(`остаток;баркод\r\n${swapped.join('\r\n')}\r\n`, /колонки переставлены: «остаток;баркод»/);
  });

  test('без заголовка: ни одна строка не принята', () => {
    const parsed = nothingGoesToWb(`${swapped.join('\r\n')}\r\n`);
    assert.equal(parsed.fileError, null);
    assert.equal(parsed.rowCount, ROWS);
    // Баркод попал в колонку остатка: это «остаток» больше 100000, такое не принимаем.
    // Остатки (0…250) попали в колонку баркода и повторяются, поэтому замечаний меньше, чем строк.
    const rowsInIssues = parsed.issues.reduce((n, i) => n + i.lines.length, 0);
    assert.equal(rowsInIssues, ROWS, 'каждая строка файла попала в отчёт');
    for (const issue of parsed.issues) assert.equal(issue.action, 'skip');
  });
});

describe('разделитель не «;»', () => {
  for (const [name, sep] of [
    ['запятая', ','],
    ['табуляция', '\t'],
  ]) {
    test(`${name}, с заголовком: файл отклонён целиком, в причине подсказка`, () => {
      const text = sampleText.replaceAll(';', sep);
      rejectedWholeFile(text, new RegExp(`не узнал заголовок.*разделитель — ${name}`));
    });

    test(`${name}, без заголовка: ни одна строка не принята`, () => {
      const parsed = nothingGoesToWb(`${dataLines.join('\r\n').replaceAll(';', sep)}\r\n`);
      assert.equal(parsed.fileError, null);
      assert.equal(parsed.issues.filter((i) => i.type === IssueType.BAD_ROW).length, ROWS);
    });
  }
});

describe('кодировка и мусор', () => {
  test('UTF-16 LE без BOM: файл отклонён целиком', () => {
    rejectedWholeFile(Buffer.from(sampleText, 'utf16le'), /нулевые байты: похоже на UTF-16 без BOM/);
  });

  test('UTF-16 BE без BOM: файл отклонён целиком', () => {
    rejectedWholeFile(Buffer.from(sampleText, 'utf16le').swap16(), /нулевые байты/);
  });

  test('UTF-16 без BOM и без заголовка: тоже отклонён', () => {
    rejectedWholeFile(Buffer.from(`${dataLines.slice(0, 50).join('\r\n')}\r\n`, 'utf16le'), /нулевые байты/);
  });

  test('нулевые байты в конце файла (файл записан не до конца): отклонён целиком', () => {
    rejectedWholeFile(Buffer.concat([sample, Buffer.alloc(512)]), /в конце файла нулевые байты/);
    rejectedWholeFile(Buffer.concat([sample.subarray(0, 20000), Buffer.alloc(4096)]), /в конце файла нулевые байты/);
  });

  test('двоичный файл с расширением .csv (например xlsx): отклонён целиком', () => {
    const fakeXlsx = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0x08, 0x00]), sample]);
    rejectedWholeFile(fakeXlsx, /нулевые байты/);
  });
});

describe('это не выгрузка', () => {
  test('«sep=;» первой строкой: файл отклонён целиком', () => {
    rejectedWholeFile(`sep=;\r\n${sampleText}`, /первая строка «sep=…»/);
  });

  test('HTML вместо CSV (страница ошибки или входа): файл отклонён целиком', () => {
    const html =
      '<!DOCTYPE html>\r\n<html><head><title>502 Bad Gateway</title></head>\r\n<body><h1>502;1</h1>\r\n4600000000017;139\r\n</body></html>\r\n';
    rejectedWholeFile(html, /похоже на HTML или XML/);
    rejectedWholeFile(`\r\n  <html>\r\n${sampleText}</html>\r\n`, /похоже на HTML или XML/);
  });

  test('незнакомый заголовок: файл отклонён целиком', () => {
    rejectedWholeFile(sampleText.replace('баркод;остаток', 'артикул;цена'), /не узнал заголовок «артикул;цена»/);
    rejectedWholeFile(sampleText.replace('баркод;остаток', 'баркод;остаток;склад'), /не узнал заголовок/);
  });

  test('JSON вместо CSV: файл отклонён целиком', () => {
    rejectedWholeFile('{"stocks":[{"sku":"4600000000017","amount":139}]}\n', /похоже на JSON/);
    rejectedWholeFile('[\n["4600000000017",139]\n]\n', /похоже на JSON/);
  });
});
