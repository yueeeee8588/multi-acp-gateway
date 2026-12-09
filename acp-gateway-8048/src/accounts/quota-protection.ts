import type { AccountQuotaSnapshot, PoolQuotaSummary, QuotaPoolKey } from '../types';

/** A missing or invalid reset time is not evidence that a pool has expired. */
export function isPoolResetExpired(pool: PoolQuotaSummary | null | undefined, nowMs: number): boolean {
  if (!pool?.resetTime) return false;
  const ts = Date.parse(pool.resetTime);
  return Number.isFinite(ts) && ts <= nowMs;
}

export function mergeProtectedQuotaSnapshot(
  previous: AccountQuotaSnapshot | null | undefined,
  incoming: AccountQuotaSnapshot | null | undefined,
  nowMs = Date.now(),
): AccountQuotaSnapshot | null {
  if (!previous) return incoming ?? null;
  if (!incoming) return previous;
  const older = incoming.fetchedAt < previous.fetchedAt;
  if (incoming.error && Object.values(previous.pools).some(Boolean)) {
    return older ? previous : { ...previous, error: incoming.error };
  }
  const keys: QuotaPoolKey[] = ['gemini_flagship', 'gemini_flash', 'third_party'];
  if (older) {
    const pools = { ...previous.pools };
    for (const key of keys) {
      const prev = previous.pools[key];
      const next = incoming.pools[key];
      pools[key] = prev ?? next;
    }
    return {
      ...incoming,
      ...previous,
      fetchedAt: Math.max(previous.fetchedAt, incoming.fetchedAt),
      subscriptionTier: previous.subscriptionTier ?? incoming.subscriptionTier,
      projectId: previous.projectId ?? incoming.projectId,
      pools,
    };
  }
  if (incoming.fetchedAt === previous.fetchedAt) {
    const pools = { ...incoming.pools };
    for (const key of keys) {
      const prev = previous.pools[key];
      if (prev) pools[key] = prev;
    }
    return { ...incoming, pools };
  }
  return incoming;
}
