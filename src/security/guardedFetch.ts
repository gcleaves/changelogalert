import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";

/**
 * fetch() for URLs that tenants supply (their OIDC provider's discovery,
 * keys, token and userinfo endpoints). Without these limits, a tenant admin
 * could point "their provider" at this server's own network and have the
 * server fetch from it (SSRF):
 *
 *  - https only;
 *  - every address the host name resolves to must be public: no loopback,
 *    private, link-local (cloud metadata at 169.254.169.254), CGNAT, ULA or
 *    other special ranges. The check happens in the socket's own DNS lookup,
 *    so a name can't resolve to a public address for the check and to an
 *    internal one for the connection (DNS rebinding);
 *  - redirects are returned, never followed;
 *  - a time limit and a size limit on the response.
 *
 * `allowPrivate` lifts the first two, for development against a provider on
 * localhost. Never set it on a server tenants can reach.
 */
export interface GuardOptions {
  allowPrivate?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

export class GuardedFetchError extends Error {}

const blocked = new net.BlockList();
for (const [net4, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net4, prefix, "ipv4");
for (const [net6, prefix] of [
  ["::", 96],            // unspecified, loopback and IPv4-compatible (::a.b.c.d)
  ["64:ff9b::", 96], ["64:ff9b:1::", 48], // NAT64: would reach IPv4 addresses we can't check
  ["100::", 64], ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], // discard, IETF, documentation, 6to4
  ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net6, prefix, "ipv6");

// IPv4-mapped IPv6 addresses (::ffff:a.b.c.d). Kept apart: BlockList also
// matches plain IPv4 addresses against this range.
const mapped = new net.BlockList();
mapped.addSubnet("::ffff:0:0", 96, "ipv6");

/** Whether an IP address is on the public internet (not one of the ranges above). */
export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family === 6) {
    if (mapped.check(address, "ipv6")) return false; // public DNS has no reason to return these
    return !blocked.check(address, "ipv6");
  }
  return false;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void;

function guardedLookup(hostname: string, options: dns.LookupOptions, callback: LookupCallback): void {
  dns.lookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
    if (err) return callback(err, "");
    const bad = addresses.find((a) => !isPublicAddress(a.address));
    if (!addresses.length || bad) {
      return callback(Object.assign(new GuardedFetchError(`${hostname} resolves to a private or reserved address.`), { code: "EADDRBLOCKED" }), "");
    }
    if (options.all) return callback(null, addresses);
    const first = addresses.find((a) => !options.family || a.family === options.family) ?? addresses[0]!;
    callback(null, first.address, first.family);
  });
}

function bodyOf(body: unknown): Buffer | undefined {
  if (body === undefined || body === null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body));
  throw new GuardedFetchError("Unsupported request body.");
}

export function createGuardedFetch(opts: GuardOptions = {}): typeof fetch {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const maxBytes = opts.maxBytes ?? 1024 * 1024;

  return (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.protocol !== "https:" && !(opts.allowPrivate && url.protocol === "http:")) {
      throw new GuardedFetchError(`Only https URLs can be fetched: ${url.origin}`);
    }
    if (url.username || url.password) throw new GuardedFetchError("URLs with credentials can't be fetched.");
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // An address written in the URL skips DNS, so check it here.
    if (!opts.allowPrivate && net.isIP(host) && !isPublicAddress(host)) {
      throw new GuardedFetchError(`${host} is a private or reserved address.`);
    }

    const headers = new Headers(init.headers);
    const body = bodyOf(init.body);
    if (body && init.body instanceof URLSearchParams && !headers.has("content-type")) {
      headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    }
    if (body) headers.set("content-length", String(body.length));
    if (!headers.has("user-agent")) headers.set("user-agent", "changelog-alert");

    return new Promise<Response>((resolve, reject) => {
      const lib = url.protocol === "https:" ? https : http;
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.destroy();
        reject(err instanceof GuardedFetchError ? err : new GuardedFetchError(`Request to ${url.origin} failed: ${err.message}`));
      };
      const req = lib.request(url, {
        method: init.method ?? "GET",
        headers: Object.fromEntries(headers.entries()),
        agent: false,
        ...(opts.allowPrivate ? {} : { lookup: guardedLookup as unknown as net.LookupFunction }),
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) return fail(new GuardedFetchError(`The response from ${url.origin} is larger than ${maxBytes} bytes.`));
          chunks.push(chunk);
        });
        res.on("error", fail);
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const out = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            for (const v of Array.isArray(value) ? value : [value]) out.append(name, v);
          }
          // Any 3-digit status gets this far; Response accepts only 200-599,
          // and throwing here (in an event handler) would crash the server.
          const raw = res.statusCode ?? 502;
          const status = raw >= 200 && raw <= 599 ? raw : 502;
          const noBody = [204, 205, 304].includes(status) || init.method === "HEAD";
          try {
            // Redirects come back as they are: the caller treats them as errors.
            resolve(new Response(noBody ? null : Buffer.concat(chunks), { status, headers: out }));
          } catch (err) {
            reject(new GuardedFetchError(`Unusable response from ${url.origin}: ${(err as Error).message}`));
          }
        });
      });
      const timer = setTimeout(() => fail(new GuardedFetchError(`${url.origin} didn't answer within ${timeoutMs / 1000} seconds.`)), timeoutMs);
      req.on("error", fail);
      const signal = init.signal;
      if (signal) {
        if (signal.aborted) return fail(new GuardedFetchError("Request aborted."));
        signal.addEventListener("abort", () => fail(new GuardedFetchError("Request aborted.")), { once: true });
      }
      req.end(body);
    });
  }) as typeof fetch;
}
