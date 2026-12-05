import { beforeEach, describe, expect, it, vi } from "vitest";

import { forgetHealth, health } from "../lib/health";
import type { StoreClient } from "../lib/store";

const configured = {
  RPC_URL: "http://127.0.0.1:8545",
  CHAIN_ID: "31337",
  CONTRACT_ADDRESS: "0x5FbDB2315678afecb367f032d93F642f64180aa3",
  OPERATOR_PRIVATE_KEY: `0x${"11".repeat(32)}`,
};
const storeThat = (ping: () => Promise<void>, kind: "redis" | "upstash" = "redis") => ({ kind, ping }) as unknown as StoreClient;

describe("/healthz", () => {
  beforeEach(() => {
    forgetHealth();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  it("ok with no store configured: a single process keeps its own", async () => {
    expect(await health(configured, () => null)).toEqual({ ok: true, store: "memory" });
  });

  it("ok when the store answers, and says which kind", async () => {
    expect(await health(configured, () => storeThat(async () => undefined))).toEqual({ ok: true, store: "redis" });
    forgetHealth();
    expect(await health(configured, () => storeThat(async () => undefined, "upstash"))).toEqual({ ok: true, store: "upstash" });
  });

  it("not ok when the store does not answer, with no detail for the caller", async () => {
    const result = await health(configured, () => storeThat(() => Promise.reject(new Error("The store at 10.0.0.5:6379 cannot be reached"))));
    expect(result).toEqual({ ok: false, store: "redis", error: "store_unavailable" });
    expect(JSON.stringify(result)).not.toContain("10.0.0.5");
  });

  it("not ok, and soon, when the store never answers", async () => {
    vi.useFakeTimers();
    const pending = health(configured, () => storeThat(() => new Promise(() => undefined)));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toEqual({ ok: false, store: "redis", error: "store_unavailable" });
    vi.useRealTimers();
  });

  it("not ok when the app is not configured, or its store setting is wrong", async () => {
    expect(await health({}, () => null)).toEqual({ ok: false, store: "memory", error: "not_configured" });
    forgetHealth();
    expect(
      await health(configured, () => {
        throw new Error("REDIS_URL must start with redis:// or rediss://");
      }),
    ).toEqual({ ok: false, store: "memory", error: "store_misconfigured" });
  });

  it("not ok where the issuers would refuse the link secret: every page would answer 500", async () => {
    const production = { ...configured, NODE_ENV: "production" };
    const notConfigured = { ok: false, store: "memory", error: "not_configured" };
    // None, in production (the container sets NODE_ENV=production).
    expect(await health(production, () => null)).toEqual(notConfigured);
    forgetHealth();
    // Under 32 bytes, anywhere.
    expect(await health({ ...production, ISSUER_LINK_SECRET: "x".repeat(31) }, () => null)).toEqual(notConfigured);
    forgetHealth();
    expect(await health({ ...configured, ISSUER_LINK_SECRET: "x".repeat(31) }, () => null)).toEqual(notConfigured);
    forgetHealth();
    // 32 bytes or more is taken, and none at all outside production (the
    // issuers make a random one per process there).
    expect(await health({ ...production, ISSUER_LINK_SECRET: "x".repeat(32) }, () => null)).toEqual({ ok: true, store: "memory" });
    forgetHealth();
    expect(await health(configured, () => null)).toEqual({ ok: true, store: "memory" });
    // The reason goes to the log, once, and never to the caller.
    expect(vi.mocked(console.warn).mock.calls.flat().join("\n")).toContain("ISSUER_LINK_SECRET is not set");
  });

  it("asks the store once however often it is asked within two seconds", async () => {
    vi.useFakeTimers();
    const ping = vi.fn(async () => undefined);
    for (let i = 0; i < 50; i++) await health(configured, () => storeThat(ping));
    expect(ping).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2_001);
    await health(configured, () => storeThat(ping));
    expect(ping).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
