
function normalizeStatus(rawStatus, kickoff) {
  const values = [];

  if (rawStatus && typeof rawStatus === 'object') {
    values.push(
      rawStatus.short,
      rawStatus.code,
      rawStatus.name,
      rawStatus.type,
      rawStatus.description,
      rawStatus.state
    );
  } else {
    values.push(rawStatus);
  }

  const raw = values
    .filter(v => v !== null && v !== undefined)
    .map(v => String(v).toLowerCase())
    .join(' ')
    .replace(/[_-]/g, ' ');

  if (/cancel|postpon|abandon|suspend|void|\bpst\b|\babd\b/.test(raw)) {
    return 'postponed';
  }

  if (/finished|full time|fulltime|ended|complete|after penalty|\baet\b|\bft\b/.test(raw)) {
    return 'finished';
  }

  if (/half time|halftime|half time break|\bht\b|interval/.test(raw)) {
    return 'halftime';
  }

  if (/not started|scheduled|fixture|pending|upcoming|timed|\bns\b/.test(raw)) {
    return 'scheduled';
  }

  if (/live|started|in play|inplay|in progress|playing|first half|second half|1st half|2nd half|\b1h\b|\b2h\b|extra time|overtime/.test(raw)) {
    return 'live';
  }

  // Başlangıç saati geçmiş diye maç otomatik canlı sayılmaz.
  // Ama sağlayıcı açıkça canlı diyorsa kickoff bunu iptal edemez.
  return 'scheduled';
}

function parseMinuteValue(value) {
  if (value === null || value === undefined || value === '') {
    return 0;
  }

  if (typeof value === 'object') {
    const elapsed = firstValue(
      value.elapsed,
      value.minute,
      value.current
    );

    const extra = firstValue(
      value.extra,
      value.added,
      value.injury_time
    );

    const base = parseMinuteValue(elapsed);
    const additional = toNumber(extra, 0);

    return base + additional;
  }

  const text = String(value).trim();
  const addedTime = text.match(/^(\d{1,3})\s*\+\s*(\d{1,2})$/);

  if (addedTime) {
    return Number(addedTime[1]) + Number(addedTime[2]);
  }

  const match = text.match(/\d{1,3}/);
  return match ? Number(match[0]) : 0;
}

function getMinute(match) {
  const value = getNested(match, [
    'minute',
    'time.elapsed',
    'time.minute',
    'fixture.status.elapsed',
    'status.elapsed',
    'elapsed',
    'match_time',
    'clock'
  ]);

  return parseMinuteValue(value);
}

function unwrapLiveData(payload) {
  const data = payload?.data ?? payload ?? {};

  return (
    data.match ??
    data.fixture ??
    data.event ??
    data
  );
}

function readSideValue(item, side) {
  if (!item || typeof item !== 'object') return null;

  const direct = side === 'home'
    ? firstValue(item.home, item.home_value, item.value_home)
    : firstValue(item.away, item.away_value, item.value_away);

  if (direct !== null) return numericValue(direct);

  const team = String(
    firstValue(item.team?.name, item.team?.type, item.side, '')
  ).toLowerCase();

  if (side === 'home' && /home|local/.test(team)) {
    return numericValue(item.value ?? item.total);
  }

  if (side === 'away' && /away|visitor/.test(team)) {
    return numericValue(item.value ?? item.total);
  }

  return null;
}

function collectStatItems(node, output = [], depth = 0) {
  if (!node || typeof node !== 'object' || depth > 8) {
    return output;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      if (item && typeof item === 'object') {
        output.push(item);
        collectStatItems(item, output, depth + 1);
      }
    }
    return output;
  }

  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') {
      collectStatItems(value, output, depth + 1);
    }
  }

  return output;
}

function extractLiveStats(payload) {
  const root = unwrapLiveData(payload);
  const items = collectStatItems(root);

  const aliases = {
    shots: /total shots|shots|totalshots/i,
    shotsOnTarget: /shots on target|shotsontarget|on target/i,
    corners: /corners|corner kicks/i,
    dangerousAttacks: /dangerous attacks|dangerousattacks/i,
    attacks: /^attacks$|total attacks/i,
    possession: /possession/i
  };

  const result = {
    homeShots: null,
    awayShots: null,
    homeShotsOnTarget: null,
    awayShotsOnTarget: null,
    homeCorners: null,
    awayCorners: null,
    homeDangerousAttacks: null,
    awayDangerousAttacks: null,
    homeAttacks: null,
    awayAttacks: null,
    homePossession: null,
    awayPossession: null,
    raw: root
  };

  const directAliases = {
    homeShots: ['homeshots', 'shotshome', 'totalshotshome'],
    awayShots: ['awayshots', 'shotsaway', 'totalshotsaway'],
    homeShotsOnTarget: ['homeshotson target'.replace(/\s/g, ''), 'shotson targethome'.replace(/\s/g, '')],
    awayShotsOnTarget: ['awayshotson target'.replace(/\s/g, ''), 'shotson targetaway'.replace(/\s/g, '')],
    homeCorners: ['homecorners', 'cornershome'],
    awayCorners: ['awaycorners', 'cornersaway'],
    homeDangerousAttacks: ['homedangerousattacks', 'dangerousattackshome'],
    awayDangerousAttacks: ['awaydangerousattacks', 'dangerousattacksaway'],
    homeAttacks: ['homeattacks', 'attackshome'],
    awayAttacks: ['awayattacks', 'attacksaway'],
    homePossession: ['homepossession', 'possessionhome'],
    awayPossession: ['awaypossession', 'possessionaway']
  };

  for (const [field, names] of Object.entries(directAliases)) {
    result[field] = findDeepValue(root, names);
  }

  for (const item of items) {
    const label = String(
      firstValue(item.type, item.name, item.stat, item.label, '')
    );

    for (const [kind, pattern] of Object.entries(aliases)) {
      if (!pattern.test(label)) continue;

      const home = readSideValue(item, 'home');
      const away = readSideValue(item, 'away');

      const homeField = `home${kind[0].toUpperCase()}${kind.slice(1)}`;
      const awayField = `away${kind[0].toUpperCase()}${kind.slice(1)}`;

      if (home !== null) result[homeField] = home;
      if (away !== null) result[awayField] = away;
    }
  }

  return result;
}

function applyLivePayloadToMatch(match, payload) {
  const live = unwrapLiveData(payload);

  const status = firstValue(
    live.status,
    live.match_status,
    live.state,
    live.fixture?.status
  );

  const minute = getMinute(live);
  const homeScore = getScore(live, 'home');
  const awayScore = getScore(live, 'away');

  if (status !== null) {
    const normalized = normalizeStatus(status, match.kickoff);

    if (
      normalized === 'live' ||
      normalized === 'halftime' ||
      normalized === 'finished'
    ) {
      match.status = normalized;
    }
  }

  if (minute > 0) match.minute = minute;
  if (homeScore !== null) match.homeScore = homeScore;
  if (awayScore !== null) match.awayScore = awayScore;

  match.updatedAt = nowIso();
}

async function fetchLiveStats(match) {
  const cached = liveStatsCache.get(match.id);

  if (
    cached &&
    Date.now() - cached.time < LIVE_POLL_MS - 1000
  ) {
    return cached.stats;
  }

  const sourceId = match.sourceIds?.pitchapi;

  if (!sourceId || !PITCHAPI_API_KEY) {
    return cached?.stats || null;
  }

  try {
    const payload = await pitchGet(
      `/v1/matches/${encodeURIComponent(sourceId)}/live`
    );

    applyLivePayloadToMatch(match, payload);

    let stats = extractLiveStats(payload);

    if (!hasUsefulStats(stats)) {
      const statsPayload = await pitchGet(
        `/v1/matches/${encodeURIComponent(sourceId)}/stats`
      );

      stats = extractLiveStats(statsPayload);
    }

    if (hasUsefulStats(stats)) {
      liveStatsCache.set(match.id, {
        time: Date.now(),
        stats
      });

      return stats;
    }

    return cached?.stats || null;
  } catch (error) {
    state.errors[`pitchapi_live_${match.id}`] = error.message;
    return cached?.stats || null;
  }
}

function calculateGoalProbability(match, stats, horizon) {
  if (!hasUsefulStats(stats)) return null;

  const minute = clamp(toNumber(match.minute, 0), 0, 150);

  if (horizon === 'firstHalf') {
    if (
      match.status === 'halftime' ||
      match.status === 'finished' ||
      minute >= 55
    ) {
      return null;
    }
  }

  if (
    horizon === 'remainingMatch' &&
    match.status === 'finished'
  ) {
    return null;
  }

  const endMinute = horizon === 'firstHalf'
    ? 55
    : minute > 90 ? 130 : 100;

  const remainingMinutes = Math.max(0, endMinute - minute);
  if (remainingMinutes <= 0) return null;

  const totalShots =
    (stats.homeShots || 0) + (stats.awayShots || 0);

  const shotsOnTarget =
    (stats.homeShotsOnTarget || 0) +
    (stats.awayShotsOnTarget || 0);

  const corners =
    (stats.homeCorners || 0) + (stats.awayCorners || 0);

  const dangerousAttacks =
    (stats.homeDangerousAttacks || 0) +
    (stats.awayDangerousAttacks || 0);

  const attacks =
    (stats.homeAttacks || 0) + (stats.awayAttacks || 0);

  const intensity =
    totalShots * 0.055 +
    shotsOnTarget * 0.19 +
    corners * 0.075 +
    dangerousAttacks * 0.008 +
    attacks * 0.0015;

  const ratePerMinute = clamp(
    0.006 + intensity / Math.max(minute, 15) * 0.09,
    0.002,
    0.075
  );

  const probability = 1 - Math.exp(
    -ratePerMinute * remainingMinutes
  );

  return clamp(Math.round(probability * 100), 1, 99);
}

async function processLiveMatches() {
  const now = Date.now();

  // Canlı olarak işaretlenmiş maçlara ek olarak,
  // başlangıç saati geçmiş ve henüz bitmemiş maçları da kontrol et.
  const candidates = state.matches.filter(match => {
    if (
      match.status === 'live' ||
      match.status === 'halftime'
    ) {
      return true;
    }

    if (match.status !== 'scheduled' || !match.kickoff) {
      return false;
    }

    const kickoff = new Date(match.kickoff).getTime();

    return kickoff <= now &&
      kickoff >= now - 4 * 60 * 60 * 1000;
  });

  if (!candidates.length) {
    state.lastLivePoll = nowIso();
    return;
  }

  const batchSize = Math.min(8, candidates.length);
  const selected = [];

  for (let i = 0; i < batchSize; i++) {
    selected.push(
      candidates[(liveCursor + i) % candidates.length]
    );
  }

  liveCursor = (liveCursor + batchSize) % candidates.length;

  for (const match of selected) {
    const stats = await fetchLiveStats(match);

    // Canlı uç nokta maçı henüz canlı olarak doğrulamadıysa
    // yalnızca tahmin üretme.
    if (
      match.status !== 'live' &&
      match.status !== 'halftime'
    ) {
      continue;
    }

    const validation = validateMatchUpdate(match);

    if (!validation.valid) {
      state.errors[`match_${match.id}`] = validation.reason;
      continue;
    }

    match.stats = stats;

    if (match.status === 'halftime') {
      match.firstHalfPrediction = {
        status: 'closed',
        olur: null,
        olmaz: null
      };

      if (!hasUsefulStats(stats)) {
        match.remainingMatchPrediction = {
          status: 'insufficient_data',
          olur: null,
          olmaz: null
        };

        continue;
      }

      const remaining = calculateGoalProbability(
        match,
        stats,
        'remainingMatch'
      );

      match.remainingMatchPrediction = remaining === null
        ? {
            status: 'insufficient_data',
            olur: null,
            olmaz: null
          }
        : {
            status: 'calculated',
            olur: remaining,
            olmaz: 100 - remaining
          };

      match.confidence = calculatePredictionConfidence(
        match,
        stats
      );

      const prediction = {
        firstHalf: match.firstHalfPrediction,
        remainingMatch: match.remainingMatchPrediction
      };

      await saveLivePrediction(match, prediction, stats);
      await saveMatchResult(match, true);
      continue;
    }

    if (!hasUsefulStats(stats)) {
      match.firstHalfPrediction = {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      };

      match.remainingMatchPrediction = {
        status: 'insufficient_data',
        olur: null,
        olmaz: null
      };

      match.confidence = {
        confidence: 0,
        level: 'düşük',
        sufficient: false
      };

      continue;
    }

    const prediction = makePrediction(match, stats);

    match.firstHalfPrediction = prediction.firstHalf;
    match.remainingMatchPrediction = prediction.remainingMatch;
    match.confidence = prediction.confidence;

    await saveLivePrediction(match, prediction, stats);
  }

  state.lastLivePoll = nowIso();
}
// DÜZELTME 1: Maç durumunu doğru tanı
function normalizeStatus(rawStatus, kickoff) {
  const raw = safeString(
    typeof rawStatus === 'object'
      ? firstValue(rawStatus.short, rawStatus.code, rawStatus.name)
      : rawStatus,
    ''
  ).toLowerCase().replace(/[_-]/g, ' ');

  if (/cancel|postpon|abandon|suspend|void|pst|abd/.test(raw)) {
    return 'postponed';
  }

  if (/finished|full time|fulltime|ended|complete|after penalty|aet|\bft\b/.test(raw)) {
    return 'finished';
  }

  if (/half time|halftime|break|\bht\b/.test(raw)) {
    return 'halftime';
  }

  if (/live|started|in play|inplay|playing|first half|second half|\b1h\b|\b2h\b|extra time|overtime/.test(raw)) {
    return 'live';
  }

  if (/not started|scheduled|fixture|pending|upcoming|timed|\bns\b/.test(raw)) {
    return 'scheduled';
  }

  return 'scheduled';
}


// DÜZELTME 2: 45+3 gibi uzatma dakikalarını oku
function getMinute(match) {
  const value = getNested(match, [
    'minute',
    'time.elapsed',
    'fixture.status.elapsed',
    'status.elapsed',
    'elapsed',
    'match_time',
    'clock'
  ]);

  if (value && typeof value === 'object') {
    return toNumber(
      firstValue(value.elapsed, value.minute, value.value),
      0
    );
  }

  if (typeof value === 'string') {
    const added = value.trim().match(/^(\d+)\s*\+\s*(\d+)$/);

    if (added) {
      return Number(added[1]) + Number(added[2]);
    }

    const normal = value.match(/\d+/);
    return normal ? Number(normal[0]) : 0;
  }

  return toNumber(value, 0);
}


// DÜZELTME 3: Gelecek gol olasılığını hesapla
function calculateGoalProbability(match, stats, horizon) {
  if (!hasUsefulStats(stats)) return null;

  const minute = clamp(toNumber(match.minute, 0), 0, 150);

  if (
    horizon === 'firstHalf' &&
    (
      match.status === 'halftime' ||
      match.status === 'finished' ||
      minute > 51
    )
  ) {
    return null;
  }

  if (
    horizon === 'remainingMatch' &&
    match.status === 'finished'
  ) {
    return null;
  }

  const endMinute = horizon === 'firstHalf' ? 51 : 100;
  const remainingMinutes = Math.max(0, endMinute - minute);

  if (remainingMinutes <= 0) return null;

  const totalShots =
    (stats.homeShots || 0) + (stats.awayShots || 0);

  const shotsOnTarget =
    (stats.homeShotsOnTarget || 0) +
    (stats.awayShotsOnTarget || 0);

  const corners =
    (stats.homeCorners || 0) + (stats.awayCorners || 0);

  const dangerousAttacks =
    (stats.homeDangerousAttacks || 0) +
    (stats.awayDangerousAttacks || 0);

  const attacks =
    (stats.homeAttacks || 0) + (stats.awayAttacks || 0);

  const intensity =
    totalShots * 0.055 +
    shotsOnTarget * 0.19 +
    corners * 0.075 +
    dangerousAttacks * 0.008 +
    attacks * 0.0015;

  const ratePerMinute = clamp(
    0.006 + intensity / Math.max(minute, 15) * 0.09,
    0.002,
    0.075
  );

  const probability = 1 - Math.exp(
    -ratePerMinute * remainingMinutes
  );

  return clamp(Math.round(probability * 100), 1, 99);
}


// DÜZELTME 4: Yeni canlı maçları keşfet ve tahminleri güncelle
async function processLiveMatches() {
  const now = Date.now();

  // Canlı olanların yanında, başlangıç saati geçmiş
  // ve son 4 saat içinde başlaması beklenen maçları da kontrol et.
  const candidates = state.matches.filter(match => {
    if (match.status === 'finished' || match.status === 'postponed') {
      return false;
    }

    if (match.status === 'live' || match.status === 'halftime') {
      return true;
    }

    if (!match.kickoff) return false;

    const kickoff = new Date(match.kickoff).getTime();

    return (
      match.status === 'scheduled' &&
      kickoff <= now + 5 * 60 * 1000 &&
      kickoff >= now - 4 * 60 * 60 * 1000
    );
  });

  if (!candidates.length) {
    state.lastLivePoll = nowIso();
    return;
  }

  const batchSize = Math.min(10, candidates.length);
  const selected = [];

  for (let index = 0; index < batchSize; index++) {
    selected.push(
      candidates[(liveCursor + index) % candidates.length]
    );
  }

  liveCursor = (liveCursor + batchSize) % candidates.length;

  for (const match of selected) {
    try {
      if (match.status === 'halftime') {
        match.firstHalfPrediction = {
          status: 'closed',
          olur: null,
          olmaz: null
        };

        await saveMatchResult(match, true);
        continue;
      }

      // Planlanan maçın gerçekten canlıya geçip geçmediğini
      // sağlayıcının canlı maç uç noktasından kontrol et.
      if (
        match.status === 'scheduled' &&
        match.sourceIds?.pitchapi
      ) {
        const livePayload = await pitchGet(
          `/v1/matches/${encodeURIComponent(
            match.sourceIds.pitchapi
          )}/live`
        );

        const root = livePayload?.data ?? livePayload;

        function findLiveValue(object, keys, depth = 0) {
          if (
            !object ||
            typeof object !== 'object' ||
            depth > 8
          ) return null;

          for (const [key, value] of Object.entries(object)) {
            const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, '');

            if (keys.includes(normalized)) return value;
          }

          for (const value of Object.values(object)) {
            if (value && typeof value === 'object') {
              const found = findLiveValue(value, keys, depth + 1);
              if (found !== null) return found;
            }
          }

          return null;
        }

        const liveFlag = findLiveValue(root, [
          'live',
          'islive',
          'inplay',
          'isplaying'
        ]);

        const rawStatus = firstValue(
          getNested(root, [
            'status',
            'match_status',
            'fixture.status',
            'state'
          ]),
          findLiveValue(root, ['status', 'matchstatus'])
        );

        const detectedStatus = normalizeStatus(rawStatus, match.kickoff);

        if (
          liveFlag !== true &&
          liveFlag !== 1 &&
          detectedStatus !== 'live' &&
          detectedStatus !== 'halftime'
        ) {
          continue;
        }

        match.status = detectedStatus === 'halftime'
          ? 'halftime'
          : 'live';

        const liveMinute = getMinute(root);

        if (liveMinute > 0) {
          match.minute = liveMinute;
        }

        const homeScore = getScore(root, 'home');
        const awayScore = getScore(root, 'away');

        if (homeScore !== null) match.homeScore = homeScore;
        if (awayScore !== null) match.awayScore = awayScore;

        const liveStats = extractLiveStats(livePayload);

        if (hasUsefulStats(liveStats)) {
          match.stats = liveStats;
          liveStatsCache.set(match.id, {
            time: Date.now(),
            stats: liveStats
          });
        }
      }

      if (match.status === 'halftime') {
        match.firstHalfPrediction = {
          status: 'closed',
          olur: null,
          olmaz: null
        };

        await saveMatchResult(match, true);
        continue;
      }

      if (match.status !== 'live') continue;

      const validation = validateMatchUpdate(match);

      if (!validation.valid) {
        state.errors[`match_${match.id}`] = validation.reason;
        continue;
      }

      const stats = await fetchLiveStats(match);

      match.stats = stats;

      if (!hasUsefulStats(stats)) {
        match.firstHalfPrediction = {
          status: 'insufficient_data',
          olur: null,
          olmaz: null
        };

        match.remainingMatchPrediction = {
          status: 'insufficient_data',
          olur: null,
          olmaz: null
        };

        match.confidence = {
          confidence: 0,
          level: 'düşük',
          sufficient: false
        };

        continue;
      }

      // Her kontrolde mevcut skor ve dakika üzerinden yeniden hesaplanır.
      // Gol atılmış olması yeni gol tahminini kapatmaz.
      const prediction = makePrediction(match, stats);

      match.firstHalfPrediction = prediction.firstHalf;
      match.remainingMatchPrediction = prediction.remainingMatch;
      match.confidence = prediction.confidence;

      await saveLivePrediction(match, prediction, stats);

    } catch (error) {
      state.errors[`match_${match.id}`] = error.message;
    }
  }

  state.lastLivePoll = nowIso();
}
