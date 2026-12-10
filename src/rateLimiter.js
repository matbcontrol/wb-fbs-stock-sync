// Ограничитель скорости для одного адреса WB.
// Запросы идут строго по одному: следующий начинается не раньше, чем предыдущий завершился
// и после этого прошло intervalMs. Отсчёт от конца, а не от начала запроса, нужен потому, что
// WB считает промежуток по своим часам: медленный запрос он обрабатывает позже, чем мы его отправили,
// и следующий, посланный «через секунду после начала», получает 429 (так было на стенде API при отладке).
// Пауза после 429 общая: пока она не кончилась, не уходит ни один запрос, а не только тот, что получил 429.

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class RateLimiter {
  #tail = Promise.resolve();
  #nextAt = 0;
  #pausedUntil = 0;

  /**
   * @param {object} [opts]
   * @param {number} [opts.intervalMs]  минимальный промежуток между началами запросов
   * @param {() => number} [opts.now]
   * @param {(ms: number) => Promise<void>} [opts.sleep]
   */
  constructor({ intervalMs = 0, now = Date.now, sleep = realSleep } = {}) {
    this.intervalMs = intervalMs;
    this.now = now;
    this.sleep = sleep;
  }

  /**
   * Дождаться своей очереди. Возвращает функцию release: её надо вызвать, когда запрос завершился
   * (ответ получен или ошибка). Пока она не вызвана, следующий запрос не начнётся.
   * @returns {Promise<() => void>}
   */
  acquire() {
    let finish;
    const finished = new Promise((resolve) => {
      finish = resolve;
    });
    const turn = this.#tail.then(async () => {
      for (;;) {
        // Пауза могла вырасти, пока мы спали (чужой 429), поэтому проверяем заново.
        const wait = Math.max(this.#nextAt, this.#pausedUntil) - this.now();
        if (wait <= 0) break;
        await this.sleep(wait);
      }
      this.#nextAt = this.now() + this.intervalMs;
    });
    this.#tail = turn.then(() => finished).catch(() => {});
    let released = false;
    return turn.then(() => () => {
      if (released) return;
      released = true;
      this.#nextAt = Math.max(this.#nextAt, this.now() + this.intervalMs); // интервал и от конца запроса
      finish();
    });
  }

  /** Общая пауза: ближайшие ms никто не отправляет запросы. */
  pauseFor(ms) {
    this.#pausedUntil = Math.max(this.#pausedUntil, this.now() + ms);
  }

  get pausedUntil() {
    return this.#pausedUntil;
  }
}
