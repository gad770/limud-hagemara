function readRecord(raw) {
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

function same(a, b) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function mergeProgress(local, remote, newest) {
  const studied = record => record?.mastered && !record.skipped;
  const best = studied(local) !== studied(remote) ? (studied(local) ? local : remote) : newest;
  const dates = [local.completedOn, remote.completedOn].filter(Boolean).sort();
  const result = {
    ...best,
    mastered: !!(local.mastered || remote.mastered),
    stars: Math.max(local.stars || 0, remote.stars || 0),
    bestScore: Math.max(local.bestScore || 0, remote.bestScore || 0),
  };
  if (studied(local) || studied(remote)) result.skipped = false;
  if (dates.length) result.completedOn = dates[0];
  if (local.attempts || remote.attempts) result.attempts = Math.max(local.attempts || 0, remote.attempts || 0);
  return result;
}

const entryMaps = new Set(['gemaraProgressV1', 'gemaraSrsV1', 'gemaraMissedWordsLog', 'gemaraSeenTips', 'gemaraRoleSrsV1', 'gemaraMiniStarsV1', 'gemaraMissLogV1']);

function mergeEntries(key, base, local, remote, localIsNewer) {
  const before = readRecord(base), ours = readRecord(local), theirs = readRecord(remote);
  const result = Object.create(null);
  for (const id of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
    if (id === '__proto__' || id === 'constructor' || id === 'prototype') continue;
    const old = before[id], a = ours[id], b = theirs[id];
    let chosen = same(a, old) ? b : same(b, old) ? a : localIsNewer ? a : b;
    if (a && b && !same(a, old) && !same(b, old)) {
      if (key === 'gemaraProgressV1') chosen = mergeProgress(a, b, chosen);
      if (key === 'gemaraSrsV1') {
        chosen = { ...chosen, misses: Math.max(a.misses || 0, b.misses || 0) };
      }
    }
    if (chosen !== undefined) result[id] = chosen;
  }
  return JSON.stringify(result);
}

export function reconcileCloudKeys(remote, local, pending, clock, restore = false) {
  const keys = restore ? { ...local } : { ...remote.keys };
  const keyUpdatedAt = restore ? {} : { ...remote.keyUpdatedAt };
  const updatedAt = Math.max(clock, (remote.updatedAt || 0) + 1);
  for (const key of restore ? Object.keys(keys) : Object.keys(pending)) {
    const ours = local[key] ?? null;
    const theirs = remote.keys?.[key] ?? null;
    const change = pending[key];
    const remoteTime = keyUpdatedAt[key] ?? remote.updatedAt;
    const localIsNewer = !remoteTime || change?.at >= remoteTime;
    let chosen = ours;
    if (!restore && theirs !== change.before && theirs !== ours) {
      chosen = entryMaps.has(key) ? mergeEntries(key, change.before, ours, theirs, localIsNewer)
        : localIsNewer ? ours : theirs;
    }
    if (chosen === null) delete keys[key];
    else keys[key] = chosen;
    if (restore || chosen !== theirs) keyUpdatedAt[key] = updatedAt;
  }
  return { keys, keyUpdatedAt, updatedAt };
}
