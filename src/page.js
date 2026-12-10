// HTML страницы состояния. Один документ, без скриптов и внешних ресурсов.
//
// Экранирование устроено так, чтобы его нельзя было забыть: разметка собирается шаблоном html`…`,
// и всё, что в него подставлено, экранируется само. Без экранирования проходит только то,
// что уже собрано тем же шаблоном. Поэтому строка с <script> из выгрузки или из ответа WB
// попадает на страницу текстом и не исполняется.
import { MARKING_STATUS } from './summary.js';
import { localDateTime } from './time.js';

/** @param {unknown} value */
export function escapeHtml(value) {
  return String(value).replace(/[&<>"'`]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;' })[ch]);
}

class Safe {
  constructor(text) {
    this.text = text;
  }
}

function render(value) {
  if (value instanceof Safe) return value.text;
  if (Array.isArray(value)) return value.map(render).join('');
  if (value === null || value === undefined || value === false) return '';
  return escapeHtml(value);
}

/** Шаблон: подстановки экранируются, кроме уже собранных этим же шаблоном кусков. */
function html(strings, ...values) {
  let out = strings[0];
  for (let i = 0; i < values.length; i++) out += render(values[i]) + strings[i + 1];
  return new Safe(out);
}

/** Время в часовом поясе сервера, то же, что печатает консоль: 06.12.2026 14:56:03 */
const when = localDateTime;

function age(min) {
  if (min === null) return '—';
  if (min < 60) return `${min} мин назад`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} ч ${min % 60} мин назад`;
  return `${Math.floor(min / 1440)} дн. назад`;
}

const RESULT = { not_confirmed: 'не подтверждено', rejected: 'отклонено WB', unsent: 'не отправлено' };

const more = (list) => (list.total > list.shown.length ? html`<p class="more">Показаны первые ${list.shown.length} из ${list.total}.</p>` : '');

function section(title, count, body, { open = false } = {}) {
  return html`<details${open ? new Safe(' open') : ''}><summary>${title} <span class="n">${count}</span></summary>${body}</details>`;
}

const table = (head, rows) => html`<table><thead><tr>${head.map((h) => html`<th>${h}</th>`)}</tr></thead><tbody>${rows.map((r) => html`<tr>${r.map((c) => html`<td>${c}</td>`)}</tr>`)}</tbody></table>`;

// Задания после выгрузки: по размеру — в файле X, заданий Y, на WB должно быть Z
const DEDUCTED_HEAD = ['Артикул', 'Размер', 'В файле', 'Заданий после выгрузки', 'На WB должно быть', 'На WB до прохода'];
const deductedRows = (list) => list.map((d) => [d.vendorCode, d.techSize, d.fileAmount, d.reserved, d.target, d.wbAmount]);
const ordersLine = (o) => {
  if (!o) return '';
  if (!o.enabled) return 'Вычет сборочных заданий выключен (ORDERS_DEDUCT=off): на WB ставится число из файла.';
  const extra = [
    o.cancelled > 0 ? ` Отменённых (не считаем): ${o.cancelled}.` : '',
    o.notInFile > 0 ? ` Размеров с заданиями, которых нет в файле: ${o.notInFile}.` : '',
    o.unmatched > 0 ? ` Заданий, не найденных в карточках: ${o.unmatched}.` : '',
  ].join('');
  return `Сборочных заданий после выгрузки (с ${when(o.since)}): ${o.counted}, размеров с заданиями: ${o.sizes}. На WB ставится «файл минус задания».${extra}`;
};

const CSS = `
:root{--ok:#1a7f37;--warn:#9a6700;--bad:#c62828;--idle:#57606a;--line:#d0d7de;--bg:#f6f8fa}
*{box-sizing:border-box}
body{font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;color:#1f2328;margin:0;background:#fff}
main{max-width:1000px;margin:0 auto;padding:16px 20px 40px}
.state{border-left:10px solid var(--idle);background:var(--bg);padding:14px 18px;margin:8px 0 18px}
.state h1{margin:0 0 4px;font-size:26px}
.state p{margin:0}
.state.ok{border-color:var(--ok)}.state.ok h1{color:var(--ok)}
.state.warn{border-color:var(--warn)}.state.warn h1{color:var(--warn)}
.state.bad{border-color:var(--bad)}.state.bad h1{color:var(--bad)}
.state.idle h1{color:var(--idle)}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
.card{border:1px solid var(--line);border-radius:6px;padding:12px 16px}
.card h2{font-size:16px;margin:0 0 8px}
dl{display:grid;grid-template-columns:auto 1fr;gap:2px 12px;margin:0}
dt{color:var(--idle)}dd{margin:0;font-variant-numeric:tabular-nums}
.alert{border:1px solid var(--warn);border-left-width:10px;border-radius:6px;padding:12px 16px;margin:16px 0;background:#fff8c5}
.alert.bad{border-color:var(--bad);background:#ffebe9}
.alert h2{font-size:17px;margin:0 0 6px}
.alert details{background:#fff}
code{background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:1px 5px;font-size:13px}
button{font:inherit;font-weight:600;padding:8px 16px;border:1px solid var(--warn);border-radius:6px;background:#fff;cursor:pointer;margin-top:8px}
details{border:1px solid var(--line);border-radius:6px;margin:10px 0;padding:0 16px}
summary{cursor:pointer;padding:10px 0;font-weight:600}
.n{display:inline-block;min-width:24px;text-align:center;background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:0 7px;font-weight:400;font-size:13px}
table{border-collapse:collapse;width:100%;margin:0 0 12px;font-size:14px}
th,td{text-align:left;padding:4px 10px 4px 0;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--idle);font-weight:400}
ul{margin:0 0 12px;padding-left:20px}
.more,.note,footer{color:var(--idle);font-size:13px}
footer{margin-top:24px;border-top:1px solid var(--line);padding-top:10px}
`;

/**
 * @param {ReturnType<import('./status.js').buildStatusModel>} m
 * @returns {string}
 */
export function renderPage(m) {
  const c = m.lastPass?.counts;
  const lists = m.lists;

  const fileCard = html`<div class="card"><h2>Файл выгрузки</h2><dl>
    <dt>Путь</dt><dd>${m.file.path}</dd>
    ${
      m.file.exists
        ? html`<dt>Изменён</dt><dd>${when(m.file.modifiedAt)}</dd>
    <dt>Возраст</dt><dd>${age(m.file.ageMin)} (устаревает через ${m.service.staleAfterMin} мин)</dd>
    <dt>Код файла</dt><dd>${m.file.code ?? '— (ещё не прочитан)'}</dd>
    <dt>Строк</dt><dd>${m.file.rows ?? '—'}</dd>`
        : html`<dt>Состояние</dt><dd>файла нет</dd>`
    }
  </dl>${m.file.newerThanLastPass ? html`<p class="note">Файл изменился после последнего прохода: следующий проход его прочитает.</p>` : ''}</div>`;

  const passCard = m.lastPass
    ? html`<div class="card"><h2>Последний проход</h2><dl>
    <dt>Начат</dt><dd>${when(m.lastPass.startedAt)}</dd>
    <dt>Длился</dt><dd>${(m.lastPass.durationMs / 1000).toFixed(1)} с</dd>
    <dt>Размеров в карточках WB</dt><dd>${c.sizesTotal}</dd>
    <dt>Остаток из файла известен</dt><dd>${c.desired}</dd>
    <dt>Совпадало с WB</dt><dd>${c.unchanged}</dd>
    <dt>Нужно было изменить</dt><dd>${c.toChange} (обнулить: ${c.zeroed})</dd>
    <dt>Подтверждено</dt><dd>${c.confirmed}</dd>
    <dt>Не подтверждено</dt><dd>${c.notConfirmed}</dd>
    <dt>Отклонено WB</dt><dd>${c.rejected}</dd>
    <dt>Не отправлено</dt><dd>${c.unsent}</dd>
  </dl>${m.orders ? html`<p>${ordersLine(m.orders)}</p>` : ''}${m.lastPass.detailed ? '' : html`<p class="note">Сервис перезапускался: списки ниже появятся после следующего прохода.</p>`}</div>`
    : html`<div class="card"><h2>Последний проход</h2><p>Проходов ещё не было.</p></div>`;

  const guard = m.guard
    ? html`<div class="alert"><h2>Предохранитель остановил проход</h2>
    <p>Остатки на WB не тронуты. Причины:</p>
    <ul>${m.guard.reasons.map((r) => html`<li>${r}</li>`)}</ul>
    <p>Код файла: <code>${m.guard.code}</code>. Если файл верный, подтвердите его кнопкой или командой <code>${m.guard.confirmCommand}</code>. Код подходит только к этому файлу.</p>
    ${
      m.guard.confirmed
        ? html`<p><strong>Подтверждение записано.</strong> Файл будет применён на следующем проходе.</p>`
        : html`<form method="post" action="/confirm"><input type="hidden" name="code" value="${m.guard.code}"><button type="submit">Файл верный, применить</button></form>`
    }</div>`
    : '';

  const crash =
    m.crash && m.state.key !== 'crashed'
      ? html`<p class="note">Последнее падение прохода: ${when(m.crash.at)} — ${m.crash.message}</p>`
      : '';

  const ow = m.otherWarehouses;
  const other =
    ow && (ow.total > 0 || ow.error)
      ? html`<div class="alert${ow.total > 0 ? new Safe(' bad') : ''}"><h2>Товар с нулём в файле продаётся с другого склада</h2>
    ${
      ow.total > 0
        ? html`<p>В файле у этих размеров остаток 0, но на других складах продавца остаток есть: ${ow.total} размеров, ${ow.units} шт. Сервис пишет только в склад ${m.service.warehouseId} и другие склады не трогает.</p>
    <details><summary>Показать размеры <span class="n">${ow.total}</span></summary>${table(['Склад', 'Артикул', 'Размер', 'Остаток там'], ow.shown.map((i) => [i.warehouseName, i.vendorCode, i.techSize, i.amount]))}${more(ow)}</details>`
        : ''
    }
    ${ow.error ? html`<p>Проверить другие склады не удалось: ${ow.error}</p>` : ''}
    <p class="note">Проверено ${when(ow.checkedAt)}: ${ow.warehouses.map((w) => w.name).join(', ') || 'других складов нет'}.</p></div>`
      : '';

  // Остальные склады, которые ведёт сервис: по карточке на склад
  const extraWh = (m.warehouses ?? []).map(
    (w) => html`<div class="alert${w.tone === 'ok' ? '' : new Safe(' bad')}"><h2>Склад «${w.name ?? ''}» (${w.id}): ${w.title}</h2>
    <p>${w.message}</p>
    ${w.counts ? html`<p>Размеров с остатком из файла: ${w.counts.desired}; совпадало с WB: ${w.counts.unchanged}; нужно было изменить: ${w.counts.toChange}; подтверждено: ${w.counts.confirmed}; не подтверждено: ${w.counts.notConfirmed}; отклонено WB: ${w.counts.rejected}; не отправлено: ${w.counts.unsent}.</p>` : ''}
    ${w.notRaised > 0 ? html`<p>На WB меньше, чем в файле, обратно не поднимаем (файл тот же): ${w.notRaised}.</p>` : ''}
    ${w.orders ? html`<p>${ordersLine(w.orders)}</p>` : ''}
    ${w.deducted && w.deducted.total > 0 ? html`${table(DEDUCTED_HEAD, deductedRows(w.deducted.shown))}${more(w.deducted)}` : ''}
    ${
      w.guard
        ? html`<p>Предохранитель остановил проход по этому складу, остатки на нём не тронуты. Причины:</p><ul>${w.guard.reasons.map((r) => html`<li>${r}</li>`)}</ul>
      ${
        w.guard.confirmed
          ? html`<p><strong>Подтверждение записано.</strong> Файл будет применён на следующем проходе.</p>`
          : html`<form method="post" action="/confirm"><input type="hidden" name="code" value="${w.guard.code}"><button type="submit">Файл верный, применить</button></form>`
      }`
        : ''
    }
    ${w.startedAt ? html`<p class="note">Последний проход ${when(w.startedAt)}.</p>` : ''}</div>`,
  );

  const mk = m.marking;
  const noCode = mk ? mk.orders.filter((o) => o.status === 'no_code').length : 0;
  const marking = mk
    ? html`<div class="alert${noCode > 0 || mk.failed ? new Safe(' bad') : ''}"><h2>Маркированные задания</h2>
    ${mk.message ? html`<p>${mk.message}</p>` : ''}
    ${noCode > 0 ? html`<p><strong>Нет кода маркировки: ${noCode}.</strong> Такие задания в поставку не добавлены. Допишите коды в файл кодов: сервис перечитывает его каждый проход.</p>` : ''}
    <p>Поставка: ${mk.supplyId ?? 'ещё не создана'}. Сервис её не закрывает и в доставку не передаёт: это делает склад.</p>
    ${
      mk.orders.length === 0
        ? html`<p>Маркированных заданий нет.</p>`
        : table(
            ['Задание', 'Артикул', 'Состояние', 'Код', 'Поставка', 'Примечание'],
            mk.orders.map((o) => [o.id, o.article ?? '', MARKING_STATUS[o.status] ?? o.status ?? '', o.code ?? '', o.supplyId ?? '', o.note ?? '']),
          )
    }
    ${mk.detailed ? html`<p class="note">Проверено ${when(mk.at)}.</p>` : html`<p class="note">Сервис перезапускался: показано записанное состояние, оно обновится после следующего прохода.</p>`}</div>`
    : '';

  const listsBlock = lists
    ? html`
    ${
      lists.deducted && lists.deducted.total > 0
        ? section(
            'Задания после выгрузки: в файле, в заданиях, на WB должно быть',
            lists.deducted.total,
            html`<p>На эти размеры после выгрузки пришли сборочные задания. Складская программа о них ещё не знает, поэтому на WB ставится число из файла минус такие задания.</p>${table(DEDUCTED_HEAD, deductedRows(lists.deducted.shown))}${more(lists.deducted)}`,
            { open: true },
          )
        : ''
    }
    ${
      lists.notRaised && lists.notRaised.total > 0
        ? section(
            'На WB меньше, чем в файле: файл тот же, остаток обратно не поднимаем',
            lists.notRaised.total,
            html`<p>Эти размеры уже стояли на WB по этому файлу, потом остаток на WB уменьшился (продажи после выгрузки). Поднимет их только новая выгрузка.</p>${table(['Артикул', 'Размер', 'На WB', 'В файле', 'Заданий после выгрузки', 'По расчёту'], lists.notRaised.shown.map((s) => [s.vendorCode, s.techSize, s.wbAmount, s.fileAmount, s.reserved ?? 0, s.target ?? s.fileAmount]))}${more(lists.notRaised)}`,
          )
        : ''
    }
    ${section(
      'Не применено: не подтверждено, отклонено WB, не отправлено',
      lists.notApplied.total,
      lists.notApplied.total === 0
        ? html`<p>В последнем проходе таких размеров нет.</p>`
        : html`${table(
            ['Артикул', 'Размер', 'Было', 'Нужно', 'На WB', 'Исход', 'Причина'],
            lists.notApplied.shown.map((x) => [x.vendorCode, x.techSize, x.from, x.to, x.actual ?? '—', RESULT[x.result] ?? x.result, x.reason ?? '']),
          )}${more(lists.notApplied)}`,
      { open: lists.notApplied.total > 0 },
    )}
    ${section(
      'Замечания по строкам файла',
      lists.issues.total,
      lists.issues.total === 0 ? html`<p>Замечаний нет.</p>` : html`<ul>${lists.issues.shown.map((i) => html`<li>${i.message}</li>`)}</ul>${more(lists.issues)}`,
    )}
    ${section(
      'Размеры, пропущенные из-за некорректных строк',
      lists.skippedSizes.total,
      lists.skippedSizes.total === 0
        ? html`<p>Таких размеров нет.</p>`
        : html`${table(['Артикул', 'Размер', 'Причина', 'Остаток на WB (не тронут)'], lists.skippedSizes.shown.map((s) => [s.vendorCode, s.techSize, s.reason, s.wbAmount]))}${more(lists.skippedSizes)}`,
    )}
    ${section(
      'Баркоды из файла, которых нет в карточках WB',
      lists.unknownBarcodes.total,
      lists.unknownBarcodes.total === 0
        ? html`<p>Таких баркодов нет.</p>`
        : html`${table(['Баркод', 'Остаток в файле', 'Строка'], lists.unknownBarcodes.shown.map((b) => [b.barcode, b.amount ?? 'некорректный', b.lines.join(', ')]))}${more(lists.unknownBarcodes)}`,
    )}
    ${section(
      'Размеры WB, которых нет в файле',
      lists.sizesNotInFile.total,
      lists.sizesNotInFile.total === 0
        ? html`<p>Таких размеров нет.</p>`
        : html`${table(['Артикул', 'Размер', 'Остаток на WB (не тронут)'], lists.sizesNotInFile.shown.map((s) => [s.vendorCode, s.techSize, s.wbAmount]))}${more(lists.sizesNotInFile)}`,
    )}`
    : '';

  const page = html`<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="20">
<title>${m.state.title} — остатки WB</title>
<style>${new Safe(CSS)}</style>
</head>
<body>
<main>
<div class="state ${m.state.tone}"><h1>${m.state.title}</h1><p>${m.state.detail}</p></div>
${guard}
<div class="grid">${fileCard}${passCard}</div>
${crash}
${extraWh}
${other}
${marking}
${listsBlock}
<footer>Склад ${m.service.warehouseId}. Проход раз в ${m.service.pollIntervalSec} с${m.service.passRunning ? ', сейчас идёт проход' : ''}. Проходов с запуска: ${m.service.passesRun}, пропущено тиков: ${m.service.skippedTicks}. Сервис запущен ${when(m.service.startedAt)}. Страница обновляется сама раз в 20 с, собрана ${when(m.now)}. Данные для программ: <a href="/api/status">/api/status</a>.</footer>
</main>
</body>
</html>
`;
  return page.text;
}
