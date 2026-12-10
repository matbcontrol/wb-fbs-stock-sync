// Время для человека: в часовом поясе машины, на которой работает сервис.
// Консоль и страница показывают одно и то же местное время; в логах и в /api/status время остаётся в UTC (ISO).

const pad = (n) => String(n).padStart(2, '0');

function toDate(value) {
  if (value === null || value === undefined) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 06.12.2026 14:56:03 */
export function localDateTime(value) {
  const d = toDate(value);
  if (!d) return '—';
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${localTime(d)}`;
}

/** 14:56:03 */
export function localTime(value = new Date()) {
  const d = toDate(value);
  if (!d) return '—';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
