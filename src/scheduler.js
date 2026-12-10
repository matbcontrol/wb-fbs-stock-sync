// Планировщик проходов. Проходы не накладываются: если прошлый ещё идёт,
// очередной тик пропускается, а не встаёт в очередь. Иначе при медленном WB проходы копились бы.

/**
 * @param {object} opts
 * @param {number} opts.intervalMs
 * @param {() => Promise<unknown>} opts.task        один проход
 * @param {(skipped: number) => void} [opts.onSkip]  тик пропущен, потому что проход ещё идёт
 * @param {(err: unknown) => void} [opts.onError]    проход упал с непредвиденной ошибкой
 */
export function createScheduler({ intervalMs, task, onSkip = () => {}, onError = () => {} }) {
  let running = null;
  let timer = null;
  const stats = { started: 0, finished: 0, skipped: 0 };

  /** Один тик: запускает проход, если прошлый закончился. Возвращает true, если проход начат. */
  function tick() {
    if (running) {
      stats.skipped++;
      onSkip(stats.skipped);
      return false;
    }
    stats.started++;
    // Проход стартует сразу, в этом же тике: к возврату из tick() он уже идёт.
    running = (async () => task())()
      .catch(onError)
      .finally(() => {
        stats.finished++;
        running = null;
      });
    return true;
  }

  return {
    stats,
    tick,
    get busy() {
      return running !== null;
    },
    /** Первый проход сразу, дальше по интервалу. */
    start() {
      tick();
      timer = setInterval(tick, intervalMs);
    },
    /** Останавливает тики и дожидается текущего прохода. */
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      if (running) await running;
    },
  };
}
