'use strict';

// VAKYR is an independent, interpretable live goal-threat index.
// It is deliberately not a probability and never feeds the production model.
const SIGNALS = [
  { key: 'xg', weight: 0.30, scale: 1.8 },
  { key: 'shotsOnTarget', weight: 0.22, scale: 3.0 },
  { key: 'shots', weight: 0.12, scale: 7.0 },
  { key: 'dangerousAttacks', weight: 0.16, scale: 22.0 },
  { key: 'bigChances', weight: 0.12, scale: 1.5 },
  { key: 'corners', weight: 0.08, scale: 2.5 }
];

function finiteNonNegative(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function metricValue(stats, key) {
  const direct = finiteNonNegative(stats[key]);
  if (direct != null) return direct;
  const home = finiteNonNegative(stats[key + 'Home']);
  const away = finiteNonNegative(stats[key + 'Away']);
  return home != null && away != null ? home + away : null;
}

function calculateVakyrThreat(stats = {}, match = {}) {
  stats = stats && typeof stats === 'object' ? stats : {};
  match = match && typeof match === 'object' ? match : {};
  const minute = finiteNonNegative(match.minute);
  const added = finiteNonNegative(match.addedMinute ?? 0);
  if (minute == null || added == null) {
    return { available: false, score: null, coverage: 0, reason: 'Maç dakikası doğrulanamadı.', model: 'VAKYR-shadow-v1' };
  }
  const half = minute <= 45 ? 1 : minute <= 90 ? 2 : 3;
  const elapsed = half === 1 ? Math.max(1, minute + added)
    : half === 2 ? Math.max(1, minute - 45 + added)
      : Math.max(1, minute + added);
  const components = {};
  let weighted = 0;
  let availableWeight = 0;

  for (const signal of SIGNALS) {
    const raw = metricValue(stats, signal.key);
    if (raw == null) continue;
    const per45 = raw * 45 / elapsed;
    const normalized = 100 * (1 - Math.exp(-per45 / signal.scale));
    components[signal.key] = {
      observed: Math.round(raw * 100) / 100,
      per45: Math.round(per45 * 100) / 100,
      score: Math.round(normalized * 10) / 10,
      weight: signal.weight
    };
    weighted += normalized * signal.weight;
    availableWeight += signal.weight;
  }

  const coverage = Math.round(availableWeight * 1000) / 10;
  if (Object.keys(components).length < 3 || coverage < 0.50) {
    return {
      available: false, score: null, coverage,
      components, reason: 'VAKYR için en az üç bağımsız sinyal ve %50 veri kapsamı gerekli.',
      model: 'VAKYR-shadow-v1'
    };
  }

  // Missing signals retain their original weights; no renormalization.
  const score = Math.round(Math.max(0, Math.min(100, weighted)) * 10) / 10;
  return {
    available: true,
    score,
    label: score >= 70 ? 'Yüksek tehdit' : score >= 40 ? 'Orta tehdit' : 'Düşük tehdit',
    coverage,
    components,
    minute: minute + added,
    half,
    model: 'VAKYR-shadow-v1',
    interpretation: '0–100 tehdit endeksidir; gol olasılığı veya başarı yüzdesi değildir.'
  };
}

function buildShadowComparison({ vakyr, betpractice, liveModel } = {}) {
  const rawProbability = liveModel?.olur;
  const probability = rawProbability == null || rawProbability === ''
    ? null : Number(rawProbability);
  return {
    mode: 'shadow_only',
    productionModelChanged: false,
    vakyr: vakyr || { available: false, score: null, reason: 'VAKYR verisi yok.' },
    betpractice: betpractice || { available: false, probability: null, reason: 'Betpractice geçmiş eşleşmesi yok.' },
    liveModelReference: probability != null && Number.isFinite(probability)
      ? probability : null,
    notice: 'VAKYR tehdit endeksi, Betpractice benzer-maç referansı ve mevcut canlı model ayrı tutulur; hiçbiri üretim olasılığını değiştirmez.'
  };
}

module.exports = { calculateVakyrThreat, buildShadowComparison };
