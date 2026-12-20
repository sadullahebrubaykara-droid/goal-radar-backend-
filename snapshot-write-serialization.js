'use strict';

async function runSerializedBatch(rows, chains, operation) {
  if (!Array.isArray(rows) || !(chains instanceof Map) || typeof operation !== 'function') {
    throw new TypeError('rows, chains, and operation are required');
  }

  const ids = [...new Set(rows.map(row => String(row?.id ?? '')).filter(Boolean))];
  const previous = ids.map(id => chains.get(id) || Promise.resolve());
  const write = Promise.all(previous.map(promise =>
    Promise.resolve(promise).catch(() => {})
  )).then(operation);

  for (const id of ids) chains.set(id, write);

  try {
    return await write;
  } finally {
    for (const id of ids) {
      if (chains.get(id) === write) chains.delete(id);
    }
  }
}

module.exports = { runSerializedBatch };
