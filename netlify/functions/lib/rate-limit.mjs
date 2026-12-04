const buckets = new Map();
const MAX_BUCKETS = 5000;

export function checkRateLimit(key, { limit, windowMs }) {
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.startedAt >= windowMs) {
    bucket = { count: 0, startedAt: now };
    buckets.set(key, bucket);
    if (buckets.size > MAX_BUCKETS) {
      const oldest = buckets.keys().next().value;
      if (oldest !== undefined) buckets.delete(oldest);
    }
  }
  bucket.count += 1;
  const allowed = bucket.count <= limit;
  const retryAfter = Math.max(1, Math.ceil((bucket.startedAt + windowMs - now) / 1000));
  return {
    allowed,
    limit,
    remaining: Math.max(0, limit - bucket.count),
    retryAfter,
  };
}

export function checkDualRateLimit(scope, ip, {
  burstLimit = 5,
  burstWindowMs = 60_000,
  dailyLimit = 40,
  dailyWindowMs = 24 * 60 * 60 * 1000,
} = {}) {
  const globalBurst = checkRateLimit(`${scope}:global:burst`, {
    limit: Math.max(burstLimit * 20, 120),
    windowMs: burstWindowMs,
  });
  if (!globalBurst.allowed) return globalBurst;
  const burst = checkRateLimit(`${scope}:burst:${ip}`, { limit: burstLimit, windowMs: burstWindowMs });
  if (!burst.allowed) return burst;
  return checkRateLimit(`${scope}:daily:${ip}`, { limit: dailyLimit, windowMs: dailyWindowMs });
}

export function resetRateLimits() {
  buckets.clear();
}
