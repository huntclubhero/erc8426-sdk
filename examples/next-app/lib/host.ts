/// What kind of host this is, read from the environment and nothing else.
/// This file imports nothing, so instrumentation.ts can ask it when the
/// server starts without loading the app: a serverless function that is
/// told "not long-running" has loaded two small functions.

type Env = Record<string, string | undefined>;

/// Is this a host whose process lives on between requests? CHAIN_WATCHERS
/// says so either way; unset, every host but Vercel is taken for one.
export function isLongRunning(env: Env = process.env): boolean {
  return env.CHAIN_WATCHERS ? env.CHAIN_WATCHERS !== "off" : !env.VERCEL;
}

/// Whether the catch-up timer was started in this process (lib/longRunning.ts
/// keeps what it started on globalThis). Asked by the issuers, which sweep
/// their owed updates themselves where no timer does it for them.
export function catchUpTimerStarted(): boolean {
  return Boolean((globalThis as unknown as { __erc8426LongRunning?: { loop: unknown } }).__erc8426LongRunning?.loop);
}

/// Five seconds over the minute the catch-up is leased for (SYNC_EVERY in
/// lib/server.ts and lib/edition.ts, the same in lib/member.ts). A turn that came
/// exactly a minute after the last would race its own lease: the store
/// counts that minute on its own clock, and where that clock runs a little
/// behind, the lease is still held, the turn does nothing, and the catch-up
/// runs every two minutes.
export const SYNC_TIMER_DEFAULT_SECONDS = 65;
export const SYNC_TIMER_MIN_SECONDS = 5;

/// SYNC_TIMER: "off" (or 0) for no timer, a number of seconds for one, and
/// unset for the default: every 65 seconds where the watchers are on, none
/// where they are off. Set a number together with CHAIN_WATCHERS=off to
/// have the timer without the watchers.
export function syncTimerSeconds(env: Env = process.env): number {
  const v = env.SYNC_TIMER?.trim().toLowerCase();
  if (!v) return isLongRunning(env) ? SYNC_TIMER_DEFAULT_SECONDS : 0;
  if (v === "off" || v === "0") return 0;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) return isLongRunning(env) ? SYNC_TIMER_DEFAULT_SECONDS : 0;
  return Math.max(n, SYNC_TIMER_MIN_SECONDS);
}
