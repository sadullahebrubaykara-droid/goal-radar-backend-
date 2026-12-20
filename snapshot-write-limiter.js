'use strict';

function createConcurrencyLimiter(maxConcurrent = 4, options = {}) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrent) || 1));
  const maxQueued = Math.max(0, Math.floor(Number(options.maxQueued ?? 1000) || 0));
  let active = 0;
  const waiting = [];

  function drain() {
    while (active < limit && waiting.length > 0) {
      const task = waiting.shift();
      active += 1;
      Promise.resolve()
        .then(task.operation)
        .then(
          value => {
            active -= 1;
            task.resolve(value);
            drain();
          },
          error => {
            active -= 1;
            task.reject(error);
            drain();
          }
        );
    }
  }

  return function runLimited(operation) {
    if (typeof operation !== 'function') {
      return Promise.reject(new TypeError('operation must be a function'));
    }
    if (active >= limit && waiting.length >= maxQueued) {
      const error = new Error('snapshot write queue is full');
      error.name = 'ConcurrencyQueueFullError';
      error.code = 'SNAPSHOT_WRITE_QUEUE_FULL';
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      waiting.push({ operation, resolve, reject });
      drain();
    });
  };
}

module.exports = { createConcurrencyLimiter };
