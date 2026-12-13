const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Recently active accounts get shorter refresh windows. Quiet accounts still
 * become due, so a busy player cannot permanently displace them.
 */
export function refreshIntervalMs(games24h, games7d, games30d = games7d) {
  if (games24h >= 3) return 30 * MINUTE;
  if (games24h >= 1 || games7d >= 3) return 90 * MINUTE;
  if (games7d >= 1) return 3 * HOUR;
  if (games30d >= 1) return 6 * HOUR;
  // Nothing in a month: one cheap check a day still catches a comeback.
  return 24 * HOUR;
}

/**
 * A score of one is due. Sorting by the score gives overdue quiet accounts a
 * turn while allowing frequent players to come back sooner.
 */
export function refreshDueScore(lastFetchedAt, games24h, games7d, now = Date.now(), games30d = games7d) {
  const fetchedAt = lastFetchedAt instanceof Date
    ? lastFetchedAt.getTime()
    : Number(lastFetchedAt);
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) return Number.MAX_SAFE_INTEGER;
  return Math.max(0, now - fetchedAt) / refreshIntervalMs(games24h, games7d, games30d);
}
