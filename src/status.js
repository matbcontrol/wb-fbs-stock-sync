// Модель состояния для страницы и /api/status. Чистая функция: собирает её из того, что сервис уже знает.
// В WB не ходит, поэтому страница открывается и когда WB недоступен, и когда проходов ещё не было.
// Токена в модели нет: из настроек берутся только склад, путь к файлу и интервалы.

const LIST_LIMIT = 200; // длинные списки на странице обрезаем, полное число показываем

/** Состояние одной фразой и тоном: ok — зелёный, warn — жёлтый, bad — красный, idle — серый. */
const STATES = {
  ok: ['ok', 'Всё применено'],
  partial: ['warn', 'Применено не всё'],
  blocked: ['warn', 'Ждёт подтверждения'],
  file_busy: ['warn', 'Файл занят, проход пропущен'],
  file_changed: ['warn', 'Файл сменился во время прохода'],
  stale: ['bad', 'Файл устарел'],
  file_clock: ['bad', 'Время файла в будущем'],
  file_missing: ['bad', 'Файла нет'],
  file_error: ['bad', 'Файл не разобран'],
  wb_down: ['bad', 'WB недоступен'],
  wb_denied: ['bad', 'WB отказал в доступе'],
  crashed: ['bad', 'Проход упал'],
  dry_run: ['idle', 'Сухой прогон'],
  none: ['idle', 'Проходов ещё не было'],
};

const cut = (list) => ({ total: list.length, shown: list.slice(0, LIST_LIMIT) });

const COUNTS = ['sizesTotal', 'desired', 'unchanged', 'toChange', 'zeroed', 'confirmed', 'notConfirmed', 'rejected', 'unsent'];

/**
 * Краткий итог прохода из state.json. Файл состояния мог быть испорчен или написан другой версией:
 * берём из него только то, что той формы, которую мы сами пишем, остальное заменяем безопасным.
 * Страница не должна падать из-за содержимого файла.
 */
function savedPass(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.status !== 'string') return null;
  const number = (v) => (Number.isFinite(v) ? v : 0);
  const text = (v) => (typeof v === 'string' ? v : null);
  return {
    status: p.status,
    message: text(p.message) ?? '',
    mode: text(p.mode) ?? 'apply',
    startedAt: text(p.startedAt),
    finishedAt: text(p.finishedAt),
    durationMs: number(p.durationMs),
    counts: Object.fromEntries(COUNTS.map((key) => [key, number(p.counts?.[key])])),
    file: p.file && typeof p.file === 'object' ? p.file : null,
    error: p.error && typeof p.error === 'object' ? p.error : null,
    guard: null,
  };
}

/**
 * @param {object} args
 * @param {ReturnType<import('./config.js').buildConfig>} args.config
 * @param {{lastResult: object|null, crash: {at: string, message: string}|null, startedAt: string, passRunning: boolean, passesRun: number, skippedTicks: number}} args.holder
 *        то, что сервис помнит в памяти: итог последнего прохода целиком и последнее падение
 * @param {{lastApplied: object|null, pending: object|null, confirmed: object|null, lastPass: object|null}} args.saved  состояние с диска
 * @param {{mtimeMs: number, size: number}|null} args.fileStat  файл выгрузки прямо сейчас
 * @param {number} args.now
 */
/**
 * Маркированные задания для страницы: итог последнего прохода, а после перезапуска — то, что записано в состоянии.
 */
function markingModel(last, saved) {
  const str = (v) => (v === null || v === undefined ? null : String(v));
  if (last && Array.isArray(last.orders)) {
    return {
      at: last.startedAt ?? null,
      supplyId: str(last.supplyId),
      message: str(last.message),
      failed: Boolean(last.error),
      detailed: true,
      orders: last.orders.slice(0, LIST_LIMIT).map((o) => ({ id: o.id, article: str(o.article), status: str(o.status), code: str(o.code), supplyId: str(o.supplyId), note: str(o.note) })),
    };
  }
  if (saved && typeof saved === 'object' && saved.orders && typeof saved.orders === 'object') {
    return {
      at: null,
      supplyId: str(saved.supplyId),
      message: null,
      failed: false,
      detailed: false,
      orders: Object.entries(saved.orders)
        .slice(0, LIST_LIMIT)
        .map(([id, o]) => ({ id, article: str(o?.article), status: str(o?.step), code: null, supplyId: str(o?.supplyId), note: str(o?.error) })),
    };
  }
  return null;
}

/** Остальные склады (кроме основного) для страницы: коротко, по итогу последнего прохода или по записанному состоянию. */
function extraWarehouses(extra) {
  return (extra ?? []).map((e) => {
    const pass = e.result ?? savedPass(e.saved?.lastPass);
    const blocked = pass?.status === 'blocked';
    const pending = e.saved?.pending && typeof e.saved.pending.code === 'string' ? e.saved.pending : null;
    const guardSource = blocked ? (e.result?.guard ?? pending) : null;
    const key = pass ? (pass.status === 'error' ? (pass.error?.kind === 'fatal' ? 'wb_denied' : 'wb_down') : pass.status) : 'none';
    const [tone, title] = STATES[key] ?? ['bad', key];
    return {
      name: e.name === null || e.name === undefined ? null : String(e.name),
      id: e.id,
      tone,
      title,
      message: pass ? String(pass.message ?? '') : 'Проходов ещё не было.',
      startedAt: pass?.startedAt ?? null,
      counts: pass?.counts ?? null,
      fileRows: e.result?.file?.rows ?? null,
      notRaised: e.result?.report?.notRaised?.length ?? 0,
      orders: e.result?.orders ?? null,
      deducted: cut(e.result?.report?.deducted ?? []),
      guard: guardSource
        ? {
            code: String(guardSource.code),
            reasons: Array.isArray(guardSource.reasons) ? guardSource.reasons.map(String) : [],
            confirmed: e.saved?.confirmed?.code === guardSource.code,
          }
        : null,
    };
  });
}

export function buildStatusModel({ config, holder, saved, fileStat, now, extra = [] }) {
  const result = holder.lastResult;
  // После перезапуска подробного итога в памяти нет: показываем краткий, сохранённый на диске.
  const pass = result ?? savedPass(saved.lastPass);
  const crashIsLatest = holder.crash && (!pass || Date.parse(holder.crash.at) >= Date.parse(pass.finishedAt ?? pass.startedAt));

  let key = 'none';
  let detail = 'Сервис запущен, первый проход ещё не закончился.';
  if (crashIsLatest) {
    key = 'crashed';
    detail = holder.crash.message;
  } else if (pass) {
    key = pass.status === 'error' ? (pass.error?.kind === 'fatal' ? 'wb_denied' : 'wb_down') : pass.status;
    detail = pass.message;
  }
  const [tone, title] = STATES[key] ?? ['bad', key];

  const file = { path: config.stocksFile, exists: fileStat !== null, modifiedAt: null, ageMin: null, size: null, code: null, rows: null, encoding: null, newerThanLastPass: false };
  if (fileStat) {
    file.modifiedAt = new Date(fileStat.mtimeMs).toISOString();
    file.ageMin = Math.max(0, Math.floor((now - fileStat.mtimeMs) / 60000));
    file.size = fileStat.size;
  }
  if (pass?.file) {
    const sameFile = fileStat && pass.file.modifiedAt === file.modifiedAt && pass.file.size === file.size;
    if (sameFile) Object.assign(file, { code: pass.file.code, rows: pass.file.rows, encoding: pass.file.encoding });
    else if (fileStat) file.newerThanLastPass = true; // файл уже сменился, следующий проход его прочитает
  }

  const blocked = key === 'blocked';
  const pending = saved.pending && typeof saved.pending === 'object' && typeof saved.pending.code === 'string' ? saved.pending : null;
  const guardSource = blocked ? (result?.guard ?? pending) : null;
  const guard = guardSource
    ? {
        code: guardSource.code,
        reasons: Array.isArray(guardSource.reasons) ? guardSource.reasons.map(String) : [],
        confirmCommand: `node src/main.js confirm ${guardSource.code}`,
        confirmed: saved.confirmed?.code === guardSource.code, // подтверждение записано, применится на следующем проходе
      }
    : null;

  const report = result?.report ?? null;
  const notApplied = (result?.changes ?? []).filter((c) => ['not_confirmed', 'rejected', 'unsent'].includes(c.result));

  return {
    now: new Date(now).toISOString(),
    state: { key, tone, title, detail },
    service: {
      warehouseId: config.warehouseId,
      pollIntervalSec: config.pollIntervalMs / 1000,
      staleAfterMin: config.staleAfterMs / 60000,
      staleAction: config.staleAction,
      startedAt: holder.startedAt,
      passRunning: holder.passRunning,
      passesRun: holder.passesRun,
      skippedTicks: holder.skippedTicks,
    },
    file,
    lastPass: pass
      ? {
          startedAt: pass.startedAt,
          finishedAt: pass.finishedAt,
          durationMs: pass.durationMs,
          mode: pass.mode,
          status: pass.status,
          message: pass.message,
          counts: pass.counts,
          detailed: result !== null,
        }
      : null,
    crash: holder.crash,
    guard,
    otherWarehouses: result?.otherWarehouses
      ? { ...result.otherWarehouses, items: undefined, total: result.otherWarehouses.items.length, shown: result.otherWarehouses.items.slice(0, LIST_LIMIT) }
      : null,
    // Сборочные задания после выгрузки, учтённые последним проходом: null, если до них проход не дошёл
    orders: result?.orders ?? null,
    marking: markingModel(holder.marking, saved.marking),
    warehouses: extraWarehouses(extra),
    lists: report
      ? {
          notRaised: cut(report.notRaised ?? []),
          deducted: cut(report.deducted ?? []),
          issues: cut(report.issues.map((i) => ({ type: i.type, lines: i.lines, message: i.message }))),
          unknownBarcodes: cut(report.unknownBarcodes),
          sizesNotInFile: cut(report.sizesNotInFile),
          skippedSizes: cut(report.skippedSizes),
          notApplied: cut(notApplied.map((c) => ({ chrtId: c.chrtId, vendorCode: c.vendorCode, techSize: c.techSize, from: c.from, to: c.to, actual: c.actual, result: c.result, reason: c.reason }))),
        }
      : null,
  };
}
