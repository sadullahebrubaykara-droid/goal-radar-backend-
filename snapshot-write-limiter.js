'use strict';

function createConcurrencyLimiter(maxConcurrent = 4) {
  const limit = Math.max(1, Math.floor(Number(maxConcurrent) || 1));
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
    return new Promise((resolve, reject) => {
      waiting.push({ operation, resolve, reject });
      drain();
    });
  };
}

module.exports = { createConcurrencyLimiter };
