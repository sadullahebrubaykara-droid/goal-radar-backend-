'use strict';

function createTrackedTaskSet() {
  const tasks = new Set();

  function track(task) {
    const tracked = Promise.resolve(task);
    tasks.add(tracked);
    tracked.finally(() => tasks.delete(tracked)).catch(() => {});
    return tracked;
  }

  async function waitForIdle() {
    while (tasks.size > 0) {
      await Promise.allSettled([...tasks]);
    }
  }

  return {
    track,
    waitForIdle,
    get size() { return tasks.size; }
  };
}

module.exports = { createTrackedTaskSet };
