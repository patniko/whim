/** Settle with `work`, or reject after `ms`. The work itself is not cancelled. */
export async function withTimeout<T>(work: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run a step that must not hold up the ones after it. A failure, or going over the limit, is only logged. */
export async function attempt(step: string, run: () => unknown, limitMs?: number): Promise<void> {
  try {
    const work = Promise.resolve().then(run);
    await (limitMs ? withTimeout(work, limitMs, `Gave up after ${limitMs / 1000} seconds`) : work);
  } catch (error) {
    console.error(`[main] ${step} failed:`, error);
  }
}
