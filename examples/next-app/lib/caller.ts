import { createHash, timingSafeEqual } from "node:crypto";

import { TRUSTED_PROXY_HEADERS, type TrustedProxy } from "@erc8426/issuer";

import type { Env } from "./store";

/// Who is calling, for the rate limits and the daily caps. Never for
/// authorization: that is the signature and the fresh read.
///
/// A Next.js route cannot see the socket a request came in on, so the app
/// knows a caller's address only from a header, and a header is worth what
/// the path it came by is worth. This says which header to believe:
///
///  - Nothing set, on Vercel: `x-real-ip`, which Vercel writes itself.
///  - Nothing set, anywhere else: no header is believed and every caller is
///    counted as one. Correct, and coarse: with real visitors put a proxy
///    in front and name it here, or one busy caller spends the limit of all.
///  - TRUST_PROXY=vercel (or cloudflare, fly, akamai): the header that
///    proxy writes over on every request (see TRUSTED_PROXY_HEADERS in
///    @erc8426/issuer).
///  - TRUST_PROXY=header:x-client-ip: a header your own proxy writes over.
///  - TRUST_PROXY=2: the address that many hops from the right of
///    X-Forwarded-For, for proxies that append to it (1 for one load
///    balancer in front).
///
/// A header is only as good as the door: whoever can reach the app without
/// going through the proxy can write the header themselves. ORIGIN_SECRET
/// closes that. When it is set, the header is believed only on a request
/// that carries the same value in `x-origin-secret` (the proxy sets it, see
/// deploy/vercel-proxy), and every request without it is counted as one
/// caller, "direct".
export type ProxyTrust = ({ kind: "none" } | { kind: "header"; header: string } | { kind: "hops"; hops: number }) & { secret?: string };

export const ORIGIN_SECRET_HEADER = "x-origin-secret";

/// Null when TRUST_PROXY is set to something that is not understood, so
/// the caller can say so and refuse to guess.
export function parseTrustProxy(value: string | undefined, onVercel: boolean): ProxyTrust | null {
  const v = value?.trim().toLowerCase();
  if (!v) return onVercel ? { kind: "header", header: TRUSTED_PROXY_HEADERS.vercel } : { kind: "none" };
  if (v === "off" || v === "none") return { kind: "none" };
  if (v in TRUSTED_PROXY_HEADERS) return { kind: "header", header: TRUSTED_PROXY_HEADERS[v as TrustedProxy] };
  if (/^[1-9]\d?$/.test(v)) return { kind: "hops", hops: Number(v) };
  const named = /^header:([a-z0-9!#$%&'*+.^_`|~-]+)$/.exec(v);
  if (named) return { kind: "header", header: named[1]! };
  return null;
}

export function proxyTrustFromEnv(env: Env = process.env): ProxyTrust {
  const parsed = parseTrustProxy(env.TRUST_PROXY, Boolean(env.VERCEL));
  if (parsed === null) {
    warnOnce(`[config] TRUST_PROXY="${env.TRUST_PROXY}" is not understood (a proxy name, header:<name>, or a number of hops). No proxy header is believed.`);
    return { kind: "none" };
  }
  const secret = env.ORIGIN_SECRET?.trim();
  return secret ? { ...parsed, secret } : parsed;
}

const warned = new Set<string>();
function warnOnce(line: string): void {
  if (warned.has(line)) return;
  warned.add(line);
  console.warn(line);
}

function sameSecret(given: string | null, expected: string): boolean {
  if (given === null) return false;
  // Compared as digests: equal length whatever was sent, and no early exit.
  const digest = (v: string) => createHash("sha256").update(v).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

/// The caller's address under `trust`, or null when it cannot be known.
/// "direct" for a request that did not come through the proxy (see above).
export function callerAddress(request: Request, trust: ProxyTrust): string | null {
  if (trust.kind === "none") return null;
  if (trust.secret && !sameSecret(request.headers.get(ORIGIN_SECRET_HEADER), trust.secret)) return "direct";
  if (trust.kind === "header") {
    const value = request.headers.get(trust.header)?.split(",")[0]?.trim();
    return value ? value : null;
  }
  const hops = (request.headers.get("x-forwarded-for") ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => hop !== "");
  return hops[hops.length - trust.hops] ?? null;
}

/// The issuers' `rateLimit.clientKey`. It is given explicitly on every
/// host, so the issuer never falls back to the header its Node adapter
/// writes: this app does not use that adapter, and nothing here would
/// write over the header if a client sent it.
export function issuerClientKey(env: Env = process.env): (request: Request) => string | null {
  const trust = proxyTrustFromEnv(env);
  return (request) => callerAddress(request, trust);
}
