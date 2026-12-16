import { BlockList, isIP } from "node:net";
import type { Request } from "express";

/** Express "trust proxy" value when TRUST_PROXY is on: proxies on this host or a private network. */
export const TRUSTED_PROXIES = "loopback, linklocal, uniquelocal";

// https://www.cloudflare.com/ips/
const CLOUDFLARE_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
  "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32",
  "2a06:98c0::/29", "2c0f:f248::/32",
];

const cloudflare = new BlockList();
for (const range of CLOUDFLARE_RANGES) {
  const [net, prefix] = range.split("/") as [string, string];
  cloudflare.addSubnet(net, Number(prefix), isIP(net) === 6 ? "ipv6" : "ipv4");
}

function normalize(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const ip = value.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
  return isIP(ip) ? ip : undefined;
}

/**
 * The visitor's IP, for rate limiting. Behind trusted proxies Express already
 * resolves X-Forwarded-For; when that lands on a Cloudflare edge, the real
 * client is in CF-Connecting-IP (only believed when the request really came
 * from Cloudflare, so it can't be spoofed by calling the proxy directly).
 */
export function clientIp(req: Request): string {
  const ip = normalize(req.ip) ?? normalize(req.socket.remoteAddress) ?? "unknown";
  if (req.app.locals.trustProxy === true && ip !== "unknown") {
    const cf = normalize(req.get("CF-Connecting-IP"));
    if (cf && cloudflare.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4")) return cf;
  }
  return ip;
}
