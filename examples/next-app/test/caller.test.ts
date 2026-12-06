import { describe, expect, it } from "vitest";

import { callerAddress, issuerClientKey, parseTrustProxy, proxyTrustFromEnv } from "../lib/caller";

const request = (headers: Record<string, string> = {}) => new Request("https://app.example/wallet-pass/1", { headers });

describe("who is calling, for the rate limits", () => {
  it("TRUST_PROXY forms", () => {
    expect(parseTrustProxy(undefined, false)).toEqual({ kind: "none" });
    expect(parseTrustProxy("", false)).toEqual({ kind: "none" });
    expect(parseTrustProxy(undefined, true)).toEqual({ kind: "header", header: "x-real-ip" });
    expect(parseTrustProxy("vercel", false)).toEqual({ kind: "header", header: "x-real-ip" });
    expect(parseTrustProxy("Cloudflare", false)).toEqual({ kind: "header", header: "cf-connecting-ip" });
    expect(parseTrustProxy("fly", false)).toEqual({ kind: "header", header: "fly-client-ip" });
    expect(parseTrustProxy("akamai", false)).toEqual({ kind: "header", header: "true-client-ip" });
    expect(parseTrustProxy("header:X-Client-IP", false)).toEqual({ kind: "header", header: "x-client-ip" });
    expect(parseTrustProxy("1", false)).toEqual({ kind: "hops", hops: 1 });
    expect(parseTrustProxy(" 2 ", false)).toEqual({ kind: "hops", hops: 2 });
    // Said out loud, it also turns Vercel's default off.
    expect(parseTrustProxy("off", true)).toEqual({ kind: "none" });
    // Not understood: null, so the caller refuses to guess.
    for (const bad of ["0", "-1", "1.5", "true", "yes", "nginx", "header:", "header:bad name", "x-real-ip"]) expect(parseTrustProxy(bad, false)).toBeNull();
  });

  it("a setting that is not understood believes no header", () => {
    expect(proxyTrustFromEnv({ TRUST_PROXY: "nginx" })).toEqual({ kind: "none" });
    expect(callerAddress(request({ "x-real-ip": "203.0.113.9", "x-forwarded-for": "203.0.113.9" }), proxyTrustFromEnv({ TRUST_PROXY: "nginx" }))).toBeNull();
  });

  it("no proxy named: every caller is one, whatever headers it sends", () => {
    const key = issuerClientKey({});
    expect(key(request())).toBeNull();
    // Each of these is a header a client can write itself.
    expect(key(request({ "x-real-ip": "203.0.113.9" }))).toBeNull();
    expect(key(request({ "x-forwarded-for": "203.0.113.9" }))).toBeNull();
    expect(key(request({ "cf-connecting-ip": "203.0.113.9", "true-client-ip": "203.0.113.9" }))).toBeNull();
    // The header the issuer's Node adapter writes: this app has no such adapter, so it is the client's too.
    expect(key(request({ "x-erc8426-remote-address": "203.0.113.9" }))).toBeNull();
  });

  it("on Vercel, as before: the address Vercel writes to x-real-ip", () => {
    const key = issuerClientKey({ VERCEL: "1" });
    expect(key(request({ "x-real-ip": "203.0.113.9", "cf-connecting-ip": "198.51.100.1", "true-client-ip": "198.51.100.2", "x-forwarded-for": "198.51.100.3" }))).toBe("203.0.113.9");
  });

  it("behind a named proxy, visitors are told apart", () => {
    const key = issuerClientKey({ TRUST_PROXY: "vercel" });
    expect(key(request({ "x-real-ip": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(key(request({ "x-real-ip": "203.0.113.10" }))).toBe("203.0.113.10");
    expect(key(request({ "x-real-ip": " 2001:db8::1 , 10.0.0.1" }))).toBe("2001:db8::1");
    // The proxy's header missing: unknown, and never some other header.
    expect(key(request({ "x-forwarded-for": "203.0.113.9", "x-erc8426-remote-address": "203.0.113.9" }))).toBeNull();
    expect(issuerClientKey({ TRUST_PROXY: "header:x-client-ip" })(request({ "x-client-ip": "203.0.113.11", "x-real-ip": "198.51.100.1" }))).toBe("203.0.113.11");
  });

  it("X-Forwarded-For by hops from the right: what the client wrote on the left is never read", () => {
    const one = issuerClientKey({ TRUST_PROXY: "1" });
    expect(one(request({ "x-forwarded-for": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(one(request({ "x-forwarded-for": "1.1.1.1, 2.2.2.2, 203.0.113.9" }))).toBe("203.0.113.9");
    const two = issuerClientKey({ TRUST_PROXY: "2" });
    expect(two(request({ "x-forwarded-for": "1.1.1.1, 203.0.113.9, 10.0.0.7" }))).toBe("203.0.113.9");
    // Fewer hops than the proxies in front would have written: unknown.
    expect(two(request({ "x-forwarded-for": "10.0.0.7" }))).toBeNull();
    expect(two(request())).toBeNull();
  });

  it("with ORIGIN_SECRET the proxy's header is believed only on a request that came through the proxy", () => {
    const env = { TRUST_PROXY: "vercel", ORIGIN_SECRET: "the-proxy-says-so" };
    const key = issuerClientKey(env);
    expect(key(request({ "x-real-ip": "203.0.113.9", "x-origin-secret": "the-proxy-says-so" }))).toBe("203.0.113.9");
    // Straight to the app, writing the header oneself: one caller, "direct",
    // whatever address is claimed. No bucket of one's own, and nobody else's.
    expect(key(request({ "x-real-ip": "203.0.113.9" }))).toBe("direct");
    expect(key(request({ "x-real-ip": "198.51.100.77", "x-origin-secret": "guess" }))).toBe("direct");
    expect(key(request({ "x-real-ip": "198.51.100.78", "x-origin-secret": "" }))).toBe("direct");
    // The same with hops.
    const hops = issuerClientKey({ TRUST_PROXY: "1", ORIGIN_SECRET: "k" });
    expect(hops(request({ "x-forwarded-for": "203.0.113.9" }))).toBe("direct");
    expect(hops(request({ "x-forwarded-for": "203.0.113.9", "x-origin-secret": "k" }))).toBe("203.0.113.9");
    // A secret with no proxy named changes nothing: there is no header to believe.
    expect(issuerClientKey({ ORIGIN_SECRET: "k" })(request({ "x-real-ip": "203.0.113.9", "x-origin-secret": "k" }))).toBeNull();
  });
});
