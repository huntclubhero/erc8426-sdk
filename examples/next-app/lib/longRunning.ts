import { isLongRunning, syncTimerSeconds } from "./host";
import { getEditionRuntime } from "./edition";
import { startLoop, type Loop } from "./loop";
import { getMemberRuntime } from "./member";
import { getRentalRuntime } from "./rental";
import { getRuntime } from "./server";
import { onShutdown, shutdown } from "./shutdown";
import type { Env } from "./store";

/// What a long-running host does by itself, with nothing calling it from
/// outside: the catch-up that /api/sync does for a host with a cron, on a
/// timer inside the process (instrumentation.ts starts it with the server).
///
/// A turn starts every issuer the app is configured for (so the watchers
/// run from the first seconds of the process, not from the first request
/// that happens to reach each one), then:
///
///  - the pet: Transfer and PassUpdate logs since the stored cursor, which
///    is also what a process that was down for a while missed;
///  - the edition: the read over the accounts it issued to, then its logs;
///  - the member pass: the same read;
///  - every issuer: the owed updates that are due (`sendOwed`), whichever
///    process left them. The first turn is the sweep a process owes at
///    its start.
///
/// Each of those is the function /api/sync and the pages call, with the
/// lease it takes there: with a shared store, once a minute at most across
/// every instance, however many of them run a timer. A turn that finds a
/// lease held (another instance, or a visitor's request, got there first)
/// leaves that step to the next turn; the sweep is made every turn. A step that fails is
/// reported and the others still run; nothing is skipped for good, since
/// the cursor moves only after its logs were applied.

export interface CatchUpSummary {
  /// Null: another instance did it within the last minute.
  pet?: { transfers: number; updates: number } | null;
  edition?: { checked: number; retired: number; transfers: number; updates: number } | null;
  member?: { checked: number; dark: number; revived: number } | null;
  owed: { made: number; left: number };
  /// One line per step that failed.
  failed: string[];
}

const firstLine = (e: unknown) => ((e as Error)?.message ?? String(e)).split("\n")[0]!;

export async function catchUp(): Promise<CatchUpSummary> {
  const failed: string[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      failed.push(`${name}: ${firstLine(e)}`);
      return undefined;
    }
  };
  // Without the pet runtime there is no configuration at all: that throws,
  // and the loop reports it.
  const rt = await getRuntime();
  const edition = await step("edition", getEditionRuntime);
  const member = await step("member pass", getMemberRuntime);
  const rental = await step("rental", getRentalRuntime);

  const summary: CatchUpSummary = { owed: { made: 0, left: 0 }, failed };
  const pet = await step("pet sync", () => rt.sync());
  if (pet !== undefined) summary.pet = pet && { transfers: pet.transfers, updates: pet.updates };
  if (edition) {
    const s = await step("edition sync", () => edition.sync());
    if (s !== undefined) summary.edition = s;
  }
  if (member) {
    const s = await step("member pass sync", () => member.sync());
    if (s !== undefined) summary.member = s && { checked: s.checked, dark: s.dark.length, revived: s.revived.length };
  }
  for (const [name, issuer] of [
    ["pet", rt.issuer],
    ["edition", edition?.issuer],
    ["member pass", member?.issuer],
    ["rental", rental?.issuer],
  ] as const) {
    if (!issuer) continue;
    const swept = await step(`${name} owed updates`, () => issuer.sendOwed());
    if (swept) {
      summary.owed.made += swept.made;
      summary.owed.left += swept.left;
    }
  }
  return summary;
}

/// What a turn did, in a line, or null when it did nothing worth a line.
export function describeTurn(s: CatchUpSummary): string | null {
  const parts: string[] = [];
  if (s.pet && s.pet.transfers + s.pet.updates > 0) parts.push(`pet: ${s.pet.transfers} transfers, ${s.pet.updates} updates`);
  if (s.edition && s.edition.retired + s.edition.transfers + s.edition.updates > 0) {
    parts.push(`edition: ${s.edition.retired} retired, ${s.edition.transfers} transfers, ${s.edition.updates} updates`);
  }
  if (s.member && s.member.dark + s.member.revived > 0) parts.push(`member pass: ${s.member.dark} dark, ${s.member.revived} back`);
  if (s.owed.made + s.owed.left > 0) parts.push(`owed updates: ${s.owed.made} made, ${s.owed.left} left`);
  return parts.length > 0 ? parts.join("; ") : null;
}

export interface Started {
  /// The timer, or null when SYNC_TIMER is off.
  loop: Loop | null;
}

/// The part of `process` the shutdown handling uses, so a test can stand in
/// for it without sending the test runner a signal.
export interface SignalSource {
  once(signal: "SIGTERM" | "SIGINT", listener: (signal: "SIGTERM" | "SIGINT") => void): unknown;
  listenerCount(signal: "SIGTERM" | "SIGINT"): number;
  exit(code: number): unknown;
}

export interface StartOptions {
  env?: Env;
  log?: (line: string) => void;
  signals?: SignalSource;
  /// Milliseconds before the first turn. Default 2000.
  firstAfterMs?: number;
}

const g = globalThis as unknown as { __erc8426LongRunning?: Started };

/// How long shutdown waits for a turn in flight. A turn that is cut short
/// loses nothing: its cursor had not moved, and what it owed is still
/// marked in the store.
const STOP_GRACE_MS = 8_000;

/// Start what a long-running host runs by itself. Once per process: a
/// second call (a dev reload, another bundle) changes nothing. Returns
/// what it started, or null on a host that is not long-running.
export function startLongRunning(options: StartOptions = {}): Started | null {
  if (g.__erc8426LongRunning) return g.__erc8426LongRunning;
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const signals = options.signals ?? process;
  const seconds = syncTimerSeconds(env);
  if (!isLongRunning(env) && seconds === 0) return null;
  const started: Started = { loop: null };
  g.__erc8426LongRunning = started;

  if (seconds > 0) {
    let lastFailure = "";
    const report = (line: string) => {
      // A failure that repeats every turn (no configuration yet, a chain
      // that is down) is said once, and again when it changes.
      if (line === lastFailure) return;
      lastFailure = line;
      console.warn(`[catch up] ${line}`);
    };
    const loop = startLoop({
      everyMs: seconds * 1000,
      // Soon after the server is up: the sweep a process owes at its start.
      firstAfterMs: options.firstAfterMs ?? 2_000,
      async task() {
        const summary = await catchUp();
        const line = describeTurn(summary);
        if (line) log(`[catch up] ${line}`);
        if (summary.failed.length > 0) report(summary.failed.join("; "));
        else lastFailure = "";
      },
      onError: (e) => report(firstLine(e)),
    });
    started.loop = loop;
    onShutdown(async () => {
      const waiting = loop.stop(STOP_GRACE_MS);
      log(`[catch up] stopping: no new turn will start${loop.busy ? ", waiting for the one in flight" : ""}`);
      await waiting;
    });
    log(`[catch up] on a timer in this process, every ${seconds} s (SYNC_TIMER)`);
  }

  // SIGTERM is how a container host asks the process to go. Next.js has its
  // own listener that closes the server and exits; this one only stops what
  // this app started. If nothing else is listening, exiting is left to us.
  const others = { SIGTERM: signals.listenerCount("SIGTERM"), SIGINT: signals.listenerCount("SIGINT") };
  const onSignal = (signal: "SIGTERM" | "SIGINT") => {
    const alone = others[signal] === 0 && signals.listenerCount(signal) === 0;
    void shutdown().then(() => {
      if (alone) signals.exit(0);
    });
  };
  signals.once("SIGTERM", onSignal);
  signals.once("SIGINT", onSignal);
  return started;
}
