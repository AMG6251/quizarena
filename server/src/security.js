// Protections added in the Stage 3 security audit. See docs/security-audit.md.

// Counts actions per key and refuses them once a limit is reached. Each key may
// do `limit` actions per `windowMs`, refilling steadily rather than all at once.
export class RateLimiter {
  constructor({ limit, windowMs }) {
    this.limit = limit;
    this.refillPerMs = limit / windowMs;
    this.buckets = new Map(); // key -> { tokens, at }
  }

  take(key, now = Date.now()) {
    const bucket = this.buckets.get(key) ?? { tokens: this.limit, at: now };
    bucket.tokens = Math.min(this.limit, bucket.tokens + (now - bucket.at) * this.refillPerMs);
    bucket.at = now;
    this.buckets.set(key, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  forget(key) {
    this.buckets.delete(key);
  }

  // Drops keys that have refilled completely, so the map can't grow forever.
  sweep(now = Date.now()) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + (now - bucket.at) * this.refillPerMs >= this.limit) this.buckets.delete(key);
    }
  }
}

// One line of JSON per security event, written to the server's output. Stage 4's
// detection rules read these lines.
export function securityEvent(type, details = {}) {
  console.log(JSON.stringify({ log: 'security', time: new Date().toISOString(), type, ...details }));
}

// A browser always sends Origin. Only pages served by this site may connect, so
// another website can't use its visitors' browsers to play or create games.
// Clients that aren't browsers (tests, the load tools) send no Origin.
export function originAllowed(origin, host, extraOrigins = []) {
  if (!origin) return true;
  if (extraOrigins.includes(origin)) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

// Security headers for every HTTP response.
export function securityHeaders(_req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' https://fonts.googleapis.com",
      'font-src https://fonts.gstatic.com',
      "img-src 'self' data:",
      "connect-src 'self'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}
