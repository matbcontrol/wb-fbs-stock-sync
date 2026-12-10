import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { manifest, sampleCsv as sample } from '../mock/fixtures.js';
import { DEFAULT_AMOUNT_HEADERS, DEFAULT_BARCODE_HEADERS, IssueType, MAX_AMOUNT, classifyAmount, decodeBuffer, parseStocksCsv } from '../src/csv.js';

const issuesOf = (parsed, type) => parsed.issues.filter((i) => i.type === type);
// Ожидаемые числа и посаженные случаи считает генератор демо-данных (scripts/make-demo-data.js)
const M = manifest.counts;
const C = manifest.cases;

describe('разбор демо-выгрузки (test/fixtures/demo-stocks.csv)', () => {
  const parsed = parseStocksCsv(sample);

  test('формат: UTF-8, заголовок, число строк и разных баркодов', () => {
    assert.equal(parsed.encoding, 'utf-8');
    assert.equal(parsed.hasHeader, true);
    assert.equal(parsed.rowCount, M.rows);
    assert.equal(parsed.barcodes.size + parsed.skipped.size, M.distinctBarcodes);
    assert.equal(parsed.barcodes.size, M.acceptedBarcodes);
    assert.equal(issuesOf(parsed, IssueType.BAD_ROW).length, 0);
  });

  test('обычная строка и ноль: берём как есть, ноль остаётся нулём', () => {
    const first = parsed.barcodes.get(C.firstRow.barcode);
    assert.equal(first.amount, Number(C.firstRow.raw));
    assert.ok(first.lines.includes(2));
    assert.equal(parsed.barcodes.get(C.lastRow.barcode).amount, Number(C.lastRow.raw)); // последняя строка файла
    const zeroDuplicate = C.duplicateSame.find((c) => c.amount === 0);
    assert.equal(parsed.barcodes.get(zeroDuplicate.barcode).amount, 0);
  });

  test('«н/д», пусто и «12,5»: товар пропущен, в отчёте строки с номерами', () => {
    const invalid = issuesOf(parsed, IssueType.INVALID_VALUE);
    assert.deepEqual(
      invalid.map((i) => [i.lines[0], i.barcode, i.raws[0], i.action]),
      manifest.issues.filter((i) => i.type === 'invalid_value').map((i) => [i.lines[0], i.barcode, i.raws[0], 'skip']),
    );
    assert.deepEqual(new Set(invalid.map((i) => i.raws[0])), new Set(['н/д', '', '12,5']));
    for (const key of ['notNumber', 'empty', 'fractional', 'twoBarcodesOneInvalid']) {
      assert.equal(parsed.skipped.get(C[key].barcode).reason, C[key].reason, key);
      assert.deepEqual(parsed.skipped.get(C[key].barcode).lines, [C[key].line]);
    }
    for (const barcode of parsed.skipped.keys()) assert.equal(parsed.barcodes.has(barcode), false);
  });

  test('«-1» и «-3»: считаем нулём и показываем', () => {
    const negative = issuesOf(parsed, IssueType.NEGATIVE);
    assert.deepEqual(
      negative.map((i) => [i.lines[0], i.barcode, i.raws[0], i.action]),
      manifest.issues.filter((i) => i.type === 'negative').map((i) => [i.lines[0], i.barcode, i.raws[0], 'zero']),
    );
    assert.deepEqual(negative.map((i) => i.raws[0]).sort(), ['-1', '-3']);
    for (const i of negative) assert.deepEqual(parsed.barcodes.get(i.barcode), { amount: 0, lines: i.lines, negative: true, duplicate: null });
  });

  test('дубли с одинаковым остатком: схлопнуты', () => {
    const same = issuesOf(parsed, IssueType.DUPLICATE_SAME);
    assert.deepEqual(
      same.map((i) => [i.barcode, i.lines]),
      manifest.issues.filter((i) => i.type === 'duplicate_same').map((i) => [i.barcode, i.lines]),
    );
    for (const c of C.duplicateSame) {
      assert.equal(parsed.barcodes.get(c.barcode).amount, c.amount);
      assert.equal(parsed.barcodes.get(c.barcode).duplicate, 'same');
    }
  });

  test('дубль с разными остатками: взято меньшее', () => {
    const conflict = issuesOf(parsed, IssueType.DUPLICATE_CONFLICT);
    const c = C.duplicateConflict;
    assert.equal(conflict.length, 1);
    assert.deepEqual(conflict[0].lines, c.lines);
    assert.deepEqual(conflict[0].raws, c.values.map(String));
    assert.equal(conflict[0].action, 'min');
    assert.deepEqual(parsed.barcodes.get(c.barcode), { amount: Math.min(...c.values), lines: c.lines, negative: false, duplicate: 'conflict' });
  });

  test('других замечаний нет: все посаженные, по порядку строк', () => {
    assert.equal(parsed.issues.length, M.issues);
    assert.deepEqual(
      parsed.issues.map((i) => ({ type: i.type, lines: i.lines, barcode: i.barcode, raws: i.raws, action: i.action })),
      manifest.issues,
    );
    for (const issue of parsed.issues) assert.match(issue.message, /^строк[аи] \d+/);
  });
});

describe('значение остатка', () => {
  test('целые от 0 до 100000 принимаются', () => {
    assert.deepEqual(classifyAmount('0'), { ok: true, amount: 0, negative: false });
    assert.deepEqual(classifyAmount(' 250 '), { ok: true, amount: 250, negative: false });
    assert.deepEqual(classifyAmount('007'), { ok: true, amount: 7, negative: false });
    assert.deepEqual(classifyAmount(String(MAX_AMOUNT)), { ok: true, amount: MAX_AMOUNT, negative: false });
  });

  test('отрицательные считаются нулём', () => {
    assert.deepEqual(classifyAmount('-1'), { ok: true, amount: 0, negative: true });
    assert.deepEqual(classifyAmount('-300'), { ok: true, amount: 0, negative: true });
  });

  test('всё остальное не угадываем', () => {
    assert.equal(classifyAmount('').reason, 'пустое значение');
    assert.equal(classifyAmount('   ').reason, 'пустое значение');
    assert.equal(classifyAmount('н/д').reason, 'не число');
    assert.equal(classifyAmount('12,5').reason, 'дробное значение');
    assert.equal(classifyAmount('12.5').reason, 'дробное значение');
    assert.equal(classifyAmount('5.0').reason, 'дробное значение');
    assert.equal(classifyAmount('-2,5').reason, 'дробное значение');
    assert.equal(classifyAmount('1 000').reason, 'не число');
    assert.equal(classifyAmount('+5').reason, 'не число');
    assert.equal(classifyAmount('1e3').reason, 'не число');
    assert.equal(classifyAmount('5 шт').reason, 'не число');
    assert.equal(classifyAmount('100001').ok, false);
    assert.equal(classifyAmount('99999999999999999999999').ok, false);
  });
});

describe('формат файла', () => {
  const expectTwo = (parsed) => {
    assert.equal(parsed.rowCount, 2);
    assert.equal(parsed.barcodes.get('2000000000011').amount, 5);
    assert.equal(parsed.barcodes.get('2000000000028').amount, 0);
    assert.equal(parsed.issues.length, 0);
  };

  test('переводы строк CRLF, LF и CR', () => {
    for (const nl of ['\r\n', '\n', '\r']) {
      expectTwo(parseStocksCsv(['баркод;остаток', '2000000000011;5', '2000000000028;0', ''].join(nl)));
      // пробелы после последнего перевода строки — это не оборванная строка
      expectTwo(parseStocksCsv(['баркод;остаток', '2000000000011;5', '2000000000028;0', '  '].join(nl)));
    }
  });

  test('заголовок узнаётся по названиям, регистр не важен', () => {
    for (const header of ['Баркод;Остаток', 'ШТРИХКОД;КОЛИЧЕСТВО', 'barcode;qty', 'штрих-код;остатки;']) {
      const parsed = parseStocksCsv(`${header}\n2000000000011;5\n2000000000028;0\n`);
      assert.equal(parsed.fileError, null, header);
      assert.equal(parsed.hasHeader, true, header);
      expectTwo(parsed);
    }
  });

  test('названия колонок задаются настройкой: другой заголовок принимается без правки кода', () => {
    const text = 'EAN;Свободно\n2000000000011;5\n2000000000028;0\n';
    // по умолчанию такой заголовок незнаком — файл отклоняется
    assert.match(parseStocksCsv(text).fileError, /не узнал заголовок «EAN;Свободно», ожидается «баркод;остаток»/);
    // с настройкой — принимается
    const parsed = parseStocksCsv(text, { barcodeHeaders: ['баркод', 'ean'], amountHeaders: ['остаток', 'свободно'] });
    assert.equal(parsed.fileError, null);
    assert.equal(parsed.hasHeader, true);
    expectTwo(parsed);
    // а переставленные колонки по-прежнему отклоняются, и подсказка называет первый вариант из настройки
    const swapped = parseStocksCsv('свободно;ean\n5;2000000000011\n', { barcodeHeaders: ['ean'], amountHeaders: ['свободно'] });
    assert.match(swapped.fileError, /колонки переставлены: «свободно;ean» вместо «ean;свободно»/);
    // настройка заменяет список, а не дополняет: прежний заголовок перестаёт узнаваться
    assert.match(parseStocksCsv('баркод;остаток\n2000000000011;5\n', { barcodeHeaders: ['ean'], amountHeaders: ['свободно'] }).fileError, /не узнал заголовок/);
  });

  test('названия колонок по умолчанию', () => {
    assert.deepEqual([...DEFAULT_BARCODE_HEADERS], ['баркод', 'штрихкод', 'штрих-код', 'barcode']);
    assert.deepEqual([...DEFAULT_AMOUNT_HEADERS], ['остаток', 'остатки', 'количество', 'stock', 'quantity', 'qty']);
  });

  test('UTF-8 с BOM', () => {
    const body = Buffer.from('баркод;остаток\r\n2000000000011;5\r\n2000000000028;0\r\n', 'utf8');
    const parsed = parseStocksCsv(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]));
    assert.equal(parsed.encoding, 'utf-8-bom');
    assert.equal(parsed.hasHeader, true);
    expectTwo(parsed);
  });

  test('Windows-1251: заголовок кириллицей не ломает разбор', () => {
    // «баркод;остаток» в Windows-1251
    const header = [0xe1, 0xe0, 0xf0, 0xea, 0xee, 0xe4, 0x3b, 0xee, 0xf1, 0xf2, 0xe0, 0xf2, 0xee, 0xea];
    const buf = Buffer.concat([Buffer.from(header), Buffer.from('\r\n2000000000011;5\r\n2000000000028;0\r\n', 'latin1')]);
    assert.deepEqual(decodeBuffer(buf).encoding, 'windows-1251');
    assert.ok(decodeBuffer(buf).text.startsWith('баркод;остаток'));
    const parsed = parseStocksCsv(buf);
    assert.equal(parsed.hasHeader, true);
    expectTwo(parsed);
  });

  test('файл без заголовка: первая строка — данные', () => {
    const parsed = parseStocksCsv('2000000000011;5\n2000000000028;0\n');
    assert.equal(parsed.hasHeader, false);
    expectTwo(parsed);
  });

  test('пробелы, кавычки, пустые строки и «;» в конце строки не мешают', () => {
    const parsed = parseStocksCsv('"баркод";"остаток"\n\n 2000000000011 ; 5 \n"2000000000028";"0";\n\n');
    assert.equal(parsed.hasHeader, true);
    expectTwo(parsed);
    assert.deepEqual(parsed.barcodes.get('2000000000028').lines, [4]);
  });

  test('ведущие нули баркода сохраняются: баркод — строка, а не число', () => {
    const parsed = parseStocksCsv('0012345678905;7\n');
    assert.equal(parsed.barcodes.get('0012345678905').amount, 7);
  });

  test('пустой файл и файл из одного заголовка: ноль строк, без ошибок', () => {
    for (const text of ['', '\r\n', 'баркод;остаток\r\n']) {
      const parsed = parseStocksCsv(text);
      assert.equal(parsed.rowCount, 0);
      assert.equal(parsed.barcodes.size, 0);
      assert.equal(parsed.issues.length, 0);
    }
  });

  test('неразбираемые строки: нет разделителя, пустой баркод, лишние колонки', () => {
    const parsed = parseStocksCsv('баркод;остаток\n2000000000011\n;5\n2000000000028;3;7\n2000000000035,4\n2000000000042;9\n');
    assert.equal(parsed.rowCount, 5);
    const bad = issuesOf(parsed, IssueType.BAD_ROW);
    assert.deepEqual(
      bad.map((i) => i.lines[0]),
      [2, 3, 4, 5],
    );
    assert.match(bad[0].message, /нет разделителя/);
    assert.match(bad[1].message, /пустой баркод/);
    assert.match(bad[2].message, /больше двух колонок/);
    assert.match(bad[3].message, /нет разделителя/); // запятая — не разделитель, не угадываем
    assert.deepEqual([...parsed.barcodes.keys()], ['2000000000042']);
  });
});

describe('баркод — только цифры', () => {
  test('«\'111», «2 22», «2,05042E+12», буквы: строка пропущена и попадает в отчёт с причиной', () => {
    const parsed = parseStocksCsv(
      ["баркод;остаток", "'111;5", '2 22;7', '2,05042E+12;9', '2.05042E+12;9', 'ABC123;1', '20000000000Х1;4', '2000000000011;5', ''].join('\n'),
    );
    assert.equal(parsed.fileError, null);
    assert.equal(parsed.rowCount, 7);
    const bad = issuesOf(parsed, IssueType.BAD_BARCODE);
    assert.deepEqual(
      bad.map((i) => i.lines[0]),
      [2, 3, 4, 5, 6, 7],
    );
    assert.equal(bad[0].message, "строка 2: баркод «'111» не из одних цифр; строка пропущена");
    assert.equal(bad[1].message, 'строка 3: баркод «2 22» не из одних цифр; строка пропущена');
    assert.equal(bad[2].message, 'строка 4: баркод «2,05042E+12» не из одних цифр; строка пропущена');
    for (const issue of bad) assert.equal(issue.action, 'skip');
    assert.deepEqual([...parsed.barcodes.keys()], ['2000000000011']);
    assert.equal(parsed.skipped.size, 0);
  });

  test('в демо-выгрузке таких строк нет', () => {
    assert.equal(issuesOf(parseStocksCsv(sample), IssueType.BAD_BARCODE).length, 0);
  });
});

describe('файл без перевода строки в конце: последняя строка могла оборваться', () => {
  test('«4600000000024;13» вместо 136: строка пропущена, товар не трогаем, остальное разобрано', () => {
    const parsed = parseStocksCsv('баркод;остаток\r\n2000000000011;5\r\n4600000000024;13');
    assert.equal(parsed.fileError, null);
    assert.equal(parsed.rowCount, 2);
    assert.deepEqual([...parsed.barcodes.keys()], ['2000000000011']);
    assert.deepEqual(parsed.skipped.get('4600000000024'), {
      lines: [3],
      raws: ['13'],
      reason: 'файл не заканчивается переводом строки, последняя строка могла оборваться',
    });
    assert.equal(parsed.issues.length, 1);
    assert.equal(parsed.issues[0].type, IssueType.TRUNCATED_LAST_ROW);
    assert.equal(parsed.issues[0].action, 'skip');
    assert.match(parsed.issues[0].message, /^строка 3: баркод 4600000000024, остаток «13» — файл не заканчивается/);
  });

  test('демо-выгрузка без последнего перевода строки: последняя строка пропущена', () => {
    const last = manifest.cases.lastRow;
    const cut = sample.subarray(0, sample.length - 2); // без CRLF в конце
    const parsed = parseStocksCsv(cut);
    assert.equal(parsed.rowCount, manifest.counts.rows);
    assert.equal(parsed.barcodes.size, manifest.counts.acceptedBarcodes - 1);
    assert.equal(parsed.barcodes.has(last.barcode), false);
    assert.equal(parsed.skipped.has(last.barcode), true);
    assert.equal(issuesOf(parsed, IssueType.TRUNCATED_LAST_ROW).length, 1);
    assert.equal(issuesOf(parsed, IssueType.TRUNCATED_LAST_ROW)[0].lines[0], last.line);
  });

  test('демо-выгрузка, оборванная посреди строки: то же самое', () => {
    const last = manifest.cases.lastRow;
    assert.ok(last.raw.length > 1, 'в последней строке остаток из двух и более цифр');
    const cut = sample.subarray(0, sample.length - 3); // остаток без последней цифры
    const parsed = parseStocksCsv(cut);
    assert.equal(parsed.skipped.get(last.barcode).raws[0], last.raw.slice(0, -1));
    assert.equal(parsed.barcodes.has(last.barcode), false);
  });

  test('оборван сам баркод или нет «;»: строка в отчёте, баркод не выдумываем', () => {
    for (const tail of ['20756', '4600000000024', '4600000000024;']) {
      const parsed = parseStocksCsv(`2000000000011;5\n${tail}`);
      assert.deepEqual([...parsed.barcodes.keys()], ['2000000000011'], tail);
      assert.equal(issuesOf(parsed, IssueType.TRUNCATED_LAST_ROW).length, 1, tail);
    }
  });

  test('оборванная строка повторяет баркод, который уже был выше: товар пропущен целиком', () => {
    const parsed = parseStocksCsv('1111111111111;136\n2222222222222;4\n1111111111111;13');
    assert.equal(parsed.barcodes.has('1111111111111'), false);
    assert.equal(parsed.skipped.has('1111111111111'), true);
    assert.equal(parsed.issues[0].type, IssueType.DUPLICATE_WITH_INVALID);
    assert.equal(parsed.barcodes.get('2222222222222').amount, 4);
  });

  test('файл из одного заголовка без перевода строки: ошибок нет, строк нет', () => {
    const parsed = parseStocksCsv('баркод;остаток');
    assert.equal(parsed.fileError, null);
    assert.equal(parsed.rowCount, 0);
    assert.equal(parsed.issues.length, 0);
  });
});

describe('дубли баркода', () => {
  test('три строки с разными остатками: берём меньшее', () => {
    const parsed = parseStocksCsv('1111111111111;7\n1111111111111;3\n1111111111111;9\n');
    assert.deepEqual(parsed.barcodes.get('1111111111111'), {
      amount: 3,
      lines: [1, 2, 3],
      negative: false,
      duplicate: 'conflict',
    });
  });

  test('отрицательное и положительное: отрицательное считаем нулём, меньшее — ноль', () => {
    const parsed = parseStocksCsv('1111111111111;-2\n1111111111111;5\n');
    assert.equal(parsed.barcodes.get('1111111111111').amount, 0);
    assert.deepEqual(
      parsed.issues.map((i) => i.type),
      [IssueType.NEGATIVE, IssueType.DUPLICATE_CONFLICT],
    );
  });

  test('дубль, где одна строка некорректна: товар пропущен целиком', () => {
    const parsed = parseStocksCsv('1111111111111;5\n2222222222222;1\n1111111111111;н/д\n');
    assert.equal(parsed.barcodes.has('1111111111111'), false);
    assert.deepEqual(parsed.skipped.get('1111111111111'), { lines: [1, 3], raws: ['5', 'н/д'], reason: 'не число' });
    assert.equal(parsed.issues.length, 1);
    assert.equal(parsed.issues[0].type, IssueType.DUPLICATE_WITH_INVALID);
    assert.equal(parsed.barcodes.get('2222222222222').amount, 1);
  });
});
