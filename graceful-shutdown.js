'use strict';

function createGracefulShutdown(options = {}) {
  const stopScheduling = options.stopScheduling || (() => {});
  const closeServer = options.closeServer || (() => Promise.resolve());
  const waitForActiveTasks = options.waitForActiveTasks || (() => Promise.resolve());
  const flushPendingWrites = options.flushPendingWrites || (() => Promise.resolve());
  const getPendingCount = options.getPendingCount || (() => 0);
  const timeoutMs = Math.max(1, Number(options.timeoutMs) || 10000);
  let shutdownPromise = null;

  function shutdown() {
    if (shutdownPromise) return shutdownPromise;

    shutdownPromise = (async () => {
      stopScheduling();

      let timedOut = false;
      let closeError = null;
      let drainError = null;
      const work = (async () => {
        await closeServer();
        await waitForActiveTasks();

        while (getPendingCount() > 0) {
          const before = getPendingCount();
          await flushPendingWrites();
          const after = getPendingCount();
          // Do not spin forever when the destination is unavailable or the
          // bounded recovery queue cannot make progress.
          if (after >= before) break;
        }
      })();

      let timeout;
      const deadline = new Promise(resolve => {
        timeout = setTimeout(() => {
          timedOut = true;
          resolve('timeout');
        }, timeoutMs);
      });

      try {
        const outcome = await Promise.race([
          work.then(() => 'complete').catch(error => {
            drainError = error;
            return 'error';
          }),
          deadline
        ]);
        if (outcome === 'timeout') {
          work.catch(error => { drainError = error; });
        }
      } finally {
        clearTimeout(timeout);
      }

      return {
        completed: !timedOut && !closeError && !drainError && getPendingCount() === 0,
        timedOut,
        pending: Math.max(0, Number(getPendingCount()) || 0),
        error: closeError || drainError ? String((closeError || drainError).message || closeError || drainError) : null
      };
    })();

    return shutdownPromise;
  }

  return { shutdown };
}

module.exports = { createGracefulShutdown };
