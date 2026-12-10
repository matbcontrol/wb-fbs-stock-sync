// Разбор выгрузки складской программы: две колонки «баркод;остаток».
// Чистые функции: с диска не читают, в сеть не ходят.
//
// Правила (решения описаны в README):
//   - целое от 0 до 100000   — берём как есть, ноль остаётся нулём;
//   - отрицательное           — считаем нулём и показываем;
//   - пусто, «н/д», дробное   — не угадываем: товар пропускаем, остаток на WB не меняется;
//   - баркод не из одних цифр — строку пропускаем и показываем;
//   - дубль с тем же остатком — схлопываем;
//   - дубль с разными         — берём меньшее и показываем;
//   - дубль, где одна из строк некорректна — товар пропускаем;
//   - файл не заканчивается переводом строки — последняя строка могла оборваться, её пропускаем;
//   - файл не того формата (не тот заголовок, не тот разделитель, нулевые байты, HTML) —
//     не разбираем совсем: на WB из такого файла ничего не уходит.

/** Предел WB API для одного остатка. */
export const MAX_AMOUNT = 100000;

export const IssueType = Object.freeze({
  FILE_ERROR: 'file_error',
  BAD_ROW: 'bad_row',
  BAD_BARCODE: 'bad_barcode',
  INVALID_VALUE: 'invalid_value',
  TRUNCATED_LAST_ROW: 'truncated_last_row',
  NEGATIVE: 'negative',
  DUPLICATE_SAME: 'duplicate_same',
  DUPLICATE_CONFLICT: 'duplicate_conflict',
  DUPLICATE_WITH_INVALID: 'duplicate_with_invalid',
});

// Заголовок узнаём только по известным названиям: незнакомый заголовок — это другой файл.
// Списки задаются настройкой (CSV_BARCODE_HEADERS, CSV_AMOUNT_HEADERS); здесь значения по умолчанию.
export const DEFAULT_BARCODE_HEADERS = Object.freeze(['баркод', 'штрихкод', 'штрих-код', 'barcode']);
export const DEFAULT_AMOUNT_HEADERS = Object.freeze(['остаток', 'остатки', 'количество', 'stock', 'quantity', 'qty']);

const TRUNCATED_REASON = 'файл не заканчивается переводом строки, последняя строка могла оборваться';

/**
 * Байты файла в текст. Складские программы пишут и в UTF-8, и в Windows-1251,
 * поэтому: BOM → по BOM; иначе строгий UTF-8; не получилось → Windows-1251.
 * @param {Uint8Array} buf
 * @returns {{text: string, encoding: string}}
 */
export function decodeBuffer(buf) {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buf.subarray(3)), encoding: 'utf-8-bom' };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(buf.subarray(2)), encoding: 'utf-16le' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf), encoding: 'utf-8' };
  } catch {
    return { text: new TextDecoder('windows-1251').decode(buf), encoding: 'windows-1251' };
  }
}

/**
 * Что делать со значением остатка.
 * @param {string} raw
 * @returns {{ok: true, amount: number, negative: boolean} | {ok: false, reason: string}}
 */
export function classifyAmount(raw) {
  const v = raw.trim();
  if (v === '') return { ok: false, reason: 'пустое значение' };
  if (/^\d+$/.test(v)) {
    const amount = Number(v);
    if (amount > MAX_AMOUNT) return { ok: false, reason: `больше ${MAX_AMOUNT}, WB такое не примет` };
    return { ok: true, amount, negative: false };
  }
  if (/^-\d+$/.test(v)) return { ok: true, amount: 0, negative: true };
  if (/^-?\d+[.,]\d+$/.test(v)) return { ok: false, reason: 'дробное значение' };
  return { ok: false, reason: 'не число' };
}

function unquote(field) {
  const f = field.trim();
  if (f.length >= 2 && f.startsWith('"') && f.endsWith('"')) return f.slice(1, -1).replaceAll('""', '"').trim();
  return f;
}

const lineWord = (lines) => (lines.length === 1 ? `строка ${lines[0]}` : `строки ${lines.join(', ')}`);
const quoteAll = (raws) => raws.map((r) => `«${r}»`).join(', ');
const short = (s) => (s.length > 60 ? `${s.slice(0, 60)}…` : s);

/**
 * @typedef {object} BarcodeStock
 * @property {number} amount                    остаток, который надо передать
 * @property {number[]} lines                   номера строк файла
 * @property {boolean} negative                 в файле было отрицательное значение
 * @property {null|'same'|'conflict'} duplicate баркод встретился несколько раз
 *
 * @typedef {object} Issue
 * @property {string} type       одно из IssueType
 * @property {string|null} barcode
 * @property {number[]} lines
 * @property {string[]} raws     значения, как в файле
 * @property {'skip'|'zero'|'min'|'collapse'} action  что сервис сделал
 * @property {string} message    текст для страницы и лога
 *
 * @typedef {object} ParsedStocks
 * @property {string} encoding
 * @property {boolean} hasHeader
 * @property {number} rowCount                 строк данных в файле
 * @property {string|null} fileError           файл не разобран целиком: причина
 * @property {Map<string, BarcodeStock>} barcodes   баркоды с понятным остатком
 * @property {Map<string, {lines: number[], raws: string[], reason: string}>} skipped  баркоды, которые нельзя трогать
 * @property {Issue[]} issues
 */

/** @returns {ParsedStocks} */
function rejectFile(encoding, reason) {
  return {
    encoding,
    hasHeader: false,
    rowCount: 0,
    fileError: reason,
    barcodes: new Map(),
    skipped: new Map(),
    warehouse: null,
    otherWarehouses: [],
    issues: [
      {
        type: IssueType.FILE_ERROR,
        barcode: null,
        lines: [],
        raws: [],
        action: 'skip',
        message: `файл не разобран: ${reason}; на WB из него ничего не отправляем`,
      },
    ],
  };
}

// Выгрузка может идти сразу по нескольким складам: «баркод;склад;остаток».
export const DEFAULT_WAREHOUSE_HEADERS = Object.freeze(['склад', 'warehouse']);

/** Заголовок «баркод;склад;остаток»? */
function isWarehouseHeader(fields, barcodeHeaders, warehouseHeaders, amountHeaders) {
  const names = fields.map((f) => f.toLowerCase());
  const has = (list, name) => list.some((h) => h.toLowerCase() === name);
  return names.length >= 3 && names.slice(3).every((f) => f === '') && has(barcodeHeaders, names[0]) && has(warehouseHeaders, names[1]) && has(amountHeaders, names[2]);
}

/** Первая строка без цифр в первой колонке — заголовок. Узнаём его или отказываемся от файла. */
function checkHeader(lineText, fields, barcodeHeaders, amountHeaders) {
  const BARCODE_HEADERS = new Set(barcodeHeaders.map((h) => h.toLowerCase()));
  const AMOUNT_HEADERS = new Set(amountHeaders.map((h) => h.toLowerCase()));
  const expected = `«${barcodeHeaders[0]};${amountHeaders[0]}»`;
  if (/^sep=/i.test(lineText.trim())) {
    return 'первая строка «sep=…» — служебная строка Excel, это не выгрузка складской программы';
  }
  const names = fields.map((f) => f.toLowerCase());
  const extraEmpty = names.slice(2).every((f) => f === '');
  if (names.length >= 2 && extraEmpty && BARCODE_HEADERS.has(names[0]) && AMOUNT_HEADERS.has(names[1])) return null;
  if (names.length >= 2 && AMOUNT_HEADERS.has(names[0]) && BARCODE_HEADERS.has(names[1])) {
    return `колонки переставлены: «${fields[0]};${fields[1]}» вместо ${expected}`;
  }
  let hint = '';
  if (fields.length === 1 && lineText.includes('\t')) hint = '; похоже, разделитель — табуляция, а нужен «;»';
  else if (fields.length === 1 && lineText.includes(',')) hint = '; похоже, разделитель — запятая, а нужен «;»';
  return `не узнал заголовок «${short(lineText.trim())}», ожидается ${expected}${hint}`;
}

/**
 * Разбирает выгрузку.
 * @param {Uint8Array|string} input
 * @param {{barcodeHeaders?: readonly string[], amountHeaders?: readonly string[]}} [options]  допустимые названия колонок
 * @returns {ParsedStocks}
 */
export function parseStocksCsv(
  input,
  { barcodeHeaders = DEFAULT_BARCODE_HEADERS, amountHeaders = DEFAULT_AMOUNT_HEADERS, warehouseHeaders = DEFAULT_WAREHOUSE_HEADERS, warehouseName = null } = {},
) {
  const { text, encoding } = typeof input === 'string' ? { text: input, encoding: 'string' } : decodeBuffer(input);

  if (text.includes('\u0000')) {
    return rejectFile(
      encoding,
      text.replace(/\u0000+$/, '').includes('\u0000')
        ? 'в файле нулевые байты: похоже на UTF-16 без BOM или на двоичный файл'
        : 'в конце файла нулевые байты: файл записан не до конца или повреждён',
    );
  }
  const start = text.trimStart()[0];
  if (start === '<') return rejectFile(encoding, 'это похоже на HTML или XML, а не на CSV');
  if (start === '{' || start === '[') return rejectFile(encoding, 'это похоже на JSON, а не на CSV');

  /** @type {Issue[]} */
  const issues = [];
  /** @type {Map<string, {line: number, raw: string, cls: any}[]>} */
  const groups = new Map();
  let hasHeader = false;
  let rowCount = 0;
  let first = true;
  // Выгрузка с колонкой «склад»: own — название своего склада в файле (настройка CSV_WAREHOUSE_NAME)
  const own = warehouseName ? String(warehouseName).trim().toLowerCase() : null;
  let byWarehouse = false;
  let ownRows = 0;
  /** @type {Map<string, number>} строк других складов по названиям */
  const otherWarehouses = new Map();

  const lines = text.split(/\r\n|\n|\r/);
  // Последняя строка без перевода строки в конце: её могли не дописать.
  const unterminated = lines[lines.length - 1].trim() !== '' ? lines.length : null;

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const line = i + 1;
    let fields = lines[i].split(';').map(unquote);

    if (first) {
      first = false;
      if (!/\d/.test(fields[0]) && !/^-?\d/.test(fields[1] ?? '')) {
        if (isWarehouseHeader(fields, barcodeHeaders, warehouseHeaders, amountHeaders)) {
          // Какие строки наши, решает настройка: угадывать склад по названию нельзя.
          if (!own) {
            return rejectFile(encoding, 'в файле есть колонка «склад», а настройка CSV_WAREHOUSE_NAME не задана: непонятно, какие строки относятся к складу WB');
          }
          byWarehouse = true;
          hasHeader = true;
          continue;
        }
        const problem = checkHeader(lines[i], fields, barcodeHeaders, amountHeaders);
        if (problem) return rejectFile(encoding, problem);
        hasHeader = true;
        continue;
      }
    }

    // Выгрузка по складам: берём только строки своего склада, остальные считаем и не трогаем.
    let noWarehouse = false;
    if (byWarehouse) {
      const warehouse = fields[1] ?? '';
      if (fields.length >= 3 && warehouse !== '' && warehouse.toLowerCase() !== own) {
        otherWarehouses.set(warehouse, (otherWarehouses.get(warehouse) ?? 0) + 1);
        continue;
      }
      noWarehouse = fields.length >= 3 && warehouse === '';
      if (fields.length >= 3 && !noWarehouse) ownRows++;
      // дальше строка разбирается как «баркод;остаток»
      fields = fields.length >= 3 ? [fields[0], ...fields.slice(2)] : [fields[0]];
    }
    rowCount++;

    const rowIssue = (type, reason) =>
      issues.push({
        type,
        barcode: null,
        lines: [line],
        raws: [lines[i]],
        action: 'skip',
        message: `строка ${line}: ${reason}; строка пропущена`,
      });

    if (noWarehouse) {
      rowIssue(IssueType.BAD_ROW, 'не указан склад');
      continue;
    }
    const barcodeOk = fields.length >= 2 && /^\d+$/.test(fields[0]);

    if (line === unterminated) {
      if (barcodeOk) {
        if (!groups.has(fields[0])) groups.set(fields[0], []);
        groups.get(fields[0]).push({ line, raw: fields[1], cls: { ok: false, reason: TRUNCATED_REASON, truncated: true } });
      } else {
        rowIssue(IssueType.TRUNCATED_LAST_ROW, `«${short(lines[i])}» — ${TRUNCATED_REASON}`);
      }
      continue;
    }
    if (fields.length < 2) {
      rowIssue(IssueType.BAD_ROW, 'нет разделителя «;»');
      continue;
    }
    if (fields[0] === '') {
      rowIssue(IssueType.BAD_ROW, 'пустой баркод');
      continue;
    }
    if (fields.slice(2).some((f) => f !== '')) {
      rowIssue(IssueType.BAD_ROW, 'больше двух колонок');
      continue;
    }
    if (!barcodeOk) {
      rowIssue(IssueType.BAD_BARCODE, `баркод «${short(fields[0])}» не из одних цифр`);
      continue;
    }

    const barcode = fields[0];
    if (!groups.has(barcode)) groups.set(barcode, []);
    groups.get(barcode).push({ line, raw: fields[1], cls: classifyAmount(fields[1]) });
  }

  const others = [...otherWarehouses].map(([name, rows]) => ({ name, rows }));
  if (byWarehouse && ownRows === 0 && others.length > 0) {
    return rejectFile(
      encoding,
      `в файле нет строк склада «${warehouseName}» (настройка CSV_WAREHOUSE_NAME); есть: ${others.map((o) => `«${short(o.name)}» ${o.rows}`).join(', ')}`,
    );
  }

  /** @type {Map<string, BarcodeStock>} */
  const barcodes = new Map();
  const skipped = new Map();

  for (const [barcode, rows] of groups) {
    const rowLines = rows.map((r) => r.line);
    const raws = rows.map((r) => r.raw);
    const invalid = rows.filter((r) => !r.cls.ok);

    if (invalid.length > 0) {
      const reason = invalid.map((r) => r.cls.reason).join('; ');
      let type = IssueType.DUPLICATE_WITH_INVALID;
      if (rows.length === 1) type = invalid[0].cls.truncated ? IssueType.TRUNCATED_LAST_ROW : IssueType.INVALID_VALUE;
      const what =
        rows.length === 1
          ? `остаток «${raws[0]}» — ${reason}`
          : `баркод повторяется, остатки ${quoteAll(raws)} — ${reason}`;
      issues.push({
        type,
        barcode,
        lines: rowLines,
        raws,
        action: 'skip',
        message: `${lineWord(rowLines)}: баркод ${barcode}, ${what}; товар пропущен, остаток на WB не меняется`,
      });
      skipped.set(barcode, { lines: rowLines, raws, reason });
      continue;
    }

    const amounts = rows.map((r) => r.cls.amount);
    const negatives = rows.filter((r) => r.cls.negative);
    for (const r of negatives) {
      issues.push({
        type: IssueType.NEGATIVE,
        barcode,
        lines: [r.line],
        raws: [r.raw],
        action: 'zero',
        message: `строка ${r.line}: баркод ${barcode}, отрицательный остаток «${r.raw}»; считаем нулём`,
      });
    }

    let duplicate = null;
    const amount = Math.min(...amounts);
    if (rows.length > 1) {
      duplicate = new Set(amounts).size === 1 ? 'same' : 'conflict';
      issues.push(
        duplicate === 'same'
          ? {
              type: IssueType.DUPLICATE_SAME,
              barcode,
              lines: rowLines,
              raws,
              action: 'collapse',
              message: `${lineWord(rowLines)}: баркод ${barcode} повторяется с одним остатком ${amount}; взят один раз`,
            }
          : {
              type: IssueType.DUPLICATE_CONFLICT,
              barcode,
              lines: rowLines,
              raws,
              action: 'min',
              message: `${lineWord(rowLines)}: баркод ${barcode} повторяется с разными остатками ${quoteAll(raws)}; взято меньшее: ${amount}`,
            },
      );
    }

    barcodes.set(barcode, { amount, lines: rowLines, negative: negatives.length > 0, duplicate });
  }

  issues.sort((a, b) => a.lines[0] - b.lines[0]);
  return { encoding, hasHeader, rowCount, fileError: null, barcodes, skipped, issues, warehouse: byWarehouse ? String(warehouseName).trim() : null, otherWarehouses: others };
}
