'use strict';

function summarizeCalibrationAccuracy(rows, scoredRows) {
  const byMatch = new Map();
  for (const row of rows || []) {
    const matchId = row?.matchId;
    if (matchId == null) continue;
    const key = String(matchId);
    if (!byMatch.has(key)) byMatch.set(key, []);
    byMatch.get(key).push(row);
  }
  const groups = [...byMatch.values()];
  const correctMatches = groups.filter(group =>
    group.every(row => (Number(row.probability) >= 50) === Boolean(row.outcome))
  ).length;
  const scored = Array.isArray(scoredRows) ? scoredRows : [];
  const correctMarkets = scored.filter(row => row.correct === true).length;
  return {
    evaluatedMatches: groups.length,
    correctMatches,
    measuredAccuracy: scored.length
      ? Math.round(correctMarkets / scored.length * 1000) / 10
      : null,
    measuredMatchAccuracy: groups.length
      ? Math.round(correctMatches / groups.length * 1000) / 10
      : null,
    resolvedMarkets: scored.length
  };
}

module.exports = { summarizeCalibrationAccuracy };
