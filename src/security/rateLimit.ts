import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";

interface Bucket { count: number; resetAt: number }

/**
 * Fixed-window in-memory rate limiter. Good for a single instance; put a shared
 * store (e.g. Redis) behind the same interface if you run several replicas.
 */
export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private lastSweep = Date.now();

  constructor(private readonly limit: number, private readonly windowMs: number) {}

  /** Records a hit; returns false once the key is over its limit. */
  hit(key: string, now = Date.now()): boolean {
    this.sweep(now);
    let b = this.buckets.get(key);
    if (!b || b.resetAt <= now) {
      b = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(key, b);
    }
    b.count++;
    return b.count <= this.limit;
  }

  isBlocked(key: string, now = Date.now()): boolean {
    const b = this.buckets.get(key);
    return !!b && b.resetAt > now && b.count >= this.limit;
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }

  retryAfterSeconds(key: string, now = Date.now()): number {
    const b = this.buckets.get(key);
    return b ? Math.max(1, Math.ceil((b.resetAt - now) / 1000)) : 1;
  }

  private sweep(now: number): void {
    if (now - this.lastSweep < 60_000) return;
    this.lastSweep = now;
    for (const [k, b] of this.buckets) if (b.resetAt <= now) this.buckets.delete(k);
  }
}

/**
 * The key to limit an address by: IPv6 addresses by their /64, since one
 * home or server usually has a whole /64 to pick addresses from.
 */
export function ipBucket(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const [head, tail] = ip.toLowerCase().split("::");
  const h = head ? head.split(":") : [];
  const t = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  return `${groups.slice(0, 4).map((g) => parseInt(g || "0", 16).toString(16)).join(":")}::/64`;
}

export function rateLimit(limiter: RateLimiter, keyFn: (req: Request, res: Response) => string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = keyFn(req, res);
    if (limiter.hit(key)) return next();
    res.setHeader("Retry-After", String(limiter.retryAfterSeconds(key)));
    res.status(429).json({ error: "rate_limited" });
  };
}
