import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/// The four issuers, stood in for: what a turn calls on each, and nothing
/// else. The real ones need a chain; the end to end smoke scripts run the
/// timer against one.
const calls: string[] = [];
const fail = new Set<string>();
const hold: { release?: () => void } = {};
const act = async <T>(name: string, value: T): Promise<T> => {
  calls.push(name);
  if (hold.release === undefined && name === "pet.sync" && fail.has("hold")) await new Promise<void>((r) => (hold.release = r));
  if (fail.has(name)) throw new Error(`${name} failed\nwith a second line`);
  return value;
};
const issuer = (name: string) => ({ sendOwed: () => act(`${name}.sendOwed`, { made: name === "pet" ? 2 : 0, left: name === "rental" ? 1 : 0 }) });
const configured = { edition: true, member: true, rental: true, pet: true };

vi.mock("../lib/server", () => ({
  getRuntime: async () => {
    if (!configured.pet) throw new Error("Missing RPC_URL, CHAIN_ID, CONTRACT_ADDRESS, OPERATOR_PRIVATE_KEY.");
    return { issuer: issuer("pet"), sync: () => act("pet.sync", { from: "1", to: "9", transfers: 3, updates: 1 }) };
  },
}));
vi.mock("../lib/edition", () => ({
  getEditionRuntime: async () => (configured.edition ? { issuer: issuer("edition"), sync: () => act("edition.sync", { checked: 4, retired: 1, transfers: 2, updates: 0 }) } : null),
}));
vi.mock("../lib/member", () => ({
  getMemberRuntime: async () => (configured.member ? { issuer: issuer("member"), sync: () => act("member.sync", { checked: 2, dark: ["0xa"], revived: [], retired: [], urlsRetired: [] }) } : null),
}));
vi.mock("../lib/rental", () => ({
  getRentalRuntime: async () => (configured.rental ? { issuer: issuer("rental") } : null),
}));

import { catchUpTimerStarted } from "../lib/host";
import { catchUp, describeTurn, startLongRunning, type SignalSource } from "../lib/longRunning";
import { onShutdown, shutdown, shuttingDown } from "../lib/shutdown";

class FakeSignals extends EventEmitter implements SignalSource {
  exits: number[] = [];
  exit(code: number) {
    this.exits.push(code);
  }
}

const g = globalThis as Record<string, unknown>;
const reset = () => {
  delete g.__erc8426LongRunning;
  delete g.__erc8426Shutdown;
  calls.length = 0;
  fail.clear();
  hold.release = undefined;
  Object.assign(configured, { edition: true, member: true, rental: true, pet: true });
};

describe("a turn of the catch-up", () => {
  beforeEach(reset);

  it("syncs each issuer that has a sync and sweeps the owed updates of all four", async () => {
    const s = await catchUp();
    expect(calls).toEqual(["pet.sync", "edition.sync", "member.sync", "pet.sendOwed", "edition.sendOwed", "member.sendOwed", "rental.sendOwed"]);
    expect(s).toEqual({
      pet: { transfers: 3, updates: 1 },
      edition: { checked: 4, retired: 1, transfers: 2, updates: 0 },
      member: { checked: 2, dark: 1, revived: 0 },
      owed: { made: 2, left: 1 },
      failed: [],
    });
    expect(describeTurn(s)).toBe("pet: 3 transfers, 1 updates; edition: 1 retired, 2 transfers, 0 updates; member pass: 1 dark, 0 back; owed updates: 2 made, 1 left");
  });

  it("only the issuers that are configured", async () => {
    Object.assign(configured, { edition: false, member: false, rental: false });
    const s = await catchUp();
    expect(calls).toEqual(["pet.sync", "pet.sendOwed"]);
    expect(s.edition).toBeUndefined();
    expect(s.member).toBeUndefined();
  });

  it("a step that fails is named and the steps after it still run", async () => {
    fail.add("pet.sync").add("edition.sendOwed");
    const s = await catchUp();
    expect(calls).toEqual(["pet.sync", "edition.sync", "member.sync", "pet.sendOwed", "edition.sendOwed", "member.sendOwed", "rental.sendOwed"]);
    expect(s.pet).toBeUndefined();
    expect(s.failed).toEqual(["pet sync: pet.sync failed", "edition owed updates: edition.sendOwed failed"]);
    expect(s.owed).toEqual({ made: 2, left: 1 });
  });

  it("a turn with nothing to say says nothing", () => {
    expect(describeTurn({ pet: null, edition: { checked: 9, retired: 0, transfers: 0, updates: 0 }, member: null, owed: { made: 0, left: 0 }, failed: [] })).toBeNull();
  });
});

describe("startLongRunning", () => {
  beforeEach(() => {
    reset();
    vi.useFakeTimers();
  });
  afterEach(async () => {
    await shutdown();
    vi.useRealTimers();
  });
  const turnsOf = (name: string) => calls.filter((c) => c === name).length;

  it("starts nothing on a host that stops a function with its response", () => {
    const signals = new FakeSignals();
    expect(startLongRunning({ env: { VERCEL: "1" }, signals, log: () => undefined })).toBeNull();
    expect(startLongRunning({ env: { CHAIN_WATCHERS: "off" }, signals, log: () => undefined })).toBeNull();
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("the timer is on by default on a long-running host, just over a minute apart, first turn two seconds in", async () => {
    const lines: string[] = [];
    expect(catchUpTimerStarted()).toBe(false);
    const started = startLongRunning({ env: {}, signals: new FakeSignals(), log: (l) => lines.push(l) });
    expect(started?.loop).not.toBeNull();
    // The issuers leave the owed sweep to the timer from here on.
    expect(catchUpTimerStarted()).toBe(true);
    expect(lines).toEqual(["[catch up] on a timer in this process, every 65 s (SYNC_TIMER)"]);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(turnsOf("pet.sync")).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnsOf("pet.sync")).toBe(1);
    // Never inside the minute the last turn's lease lasts.
    await vi.advanceTimersByTimeAsync(64_999);
    expect(turnsOf("pet.sync")).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(turnsOf("pet.sync")).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * 65_000);
    expect(turnsOf("pet.sync")).toBe(12);
    expect(lines.filter((l) => l.startsWith("[catch up] pet:"))).toHaveLength(12);
  });

  it("is started once, however often it is asked", async () => {
    const signals = new FakeSignals();
    const first = startLongRunning({ env: {}, signals, log: () => undefined });
    for (let i = 0; i < 5; i++) expect(startLongRunning({ env: { SYNC_TIMER: "5" }, signals, log: () => undefined })).toBe(first);
    expect(signals.listenerCount("SIGTERM")).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000 + 3 * 65_000);
    expect(turnsOf("pet.sync")).toBe(4);
  });

  it("SYNC_TIMER sets the interval, turns it off, and turns it on where the watchers are off", async () => {
    const quiet = { signals: new FakeSignals(), log: () => undefined };
    expect(startLongRunning({ env: { SYNC_TIMER: "off" }, ...quiet })?.loop).toBeNull();
    // No timer: each issuer keeps its own sweep (owedAtStart in lib/server.ts).
    expect(catchUpTimerStarted()).toBe(false);
    reset();
    expect(startLongRunning({ env: { SYNC_TIMER: "0" }, ...quiet })?.loop).toBeNull();
    reset();
    startLongRunning({ env: { CHAIN_WATCHERS: "off", SYNC_TIMER: "15" }, ...quiet });
    await vi.advanceTimersByTimeAsync(2_000 + 45_000);
    expect(turnsOf("pet.sync")).toBe(4);
    await shutdown();
    reset();
    // Too small or not a number: the floor, and the default.
    startLongRunning({ env: { SYNC_TIMER: "1" }, ...quiet });
    await vi.advanceTimersByTimeAsync(2_000 + 10_000);
    expect(turnsOf("pet.sync")).toBe(3);
    await shutdown();
    reset();
    startLongRunning({ env: { SYNC_TIMER: "soon" }, ...quiet });
    await vi.advanceTimersByTimeAsync(2_000 + 65_000);
    expect(turnsOf("pet.sync")).toBe(2);
  });

  it("a turn that fails does not end the process or the timer, and says a repeating failure once", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    configured.pet = false;
    startLongRunning({ env: {}, signals: new FakeSignals(), log: () => undefined });
    await vi.advanceTimersByTimeAsync(2_000 + 5 * 65_000);
    // No configuration yet (the app before `pnpm chain`): six turns, one line.
    expect(warn.mock.calls.map((c) => c[0])).toEqual(["[catch up] Missing RPC_URL, CHAIN_ID, CONTRACT_ADDRESS, OPERATOR_PRIVATE_KEY."]);
    // It is configured now; then one step starts failing, and recovers.
    configured.pet = true;
    await vi.advanceTimersByTimeAsync(65_000);
    expect(turnsOf("pet.sync")).toBe(1);
    fail.add("member.sync");
    await vi.advanceTimersByTimeAsync(3 * 65_000);
    fail.clear();
    await vi.advanceTimersByTimeAsync(65_000);
    fail.add("member.sync");
    await vi.advanceTimersByTimeAsync(65_000);
    expect(warn.mock.calls.map((c) => c[0]).slice(1)).toEqual(["[catch up] member pass sync: member.sync failed", "[catch up] member pass sync: member.sync failed"]);
    expect(turnsOf("pet.sync")).toBe(6);
    warn.mockRestore();
    vi.useRealTimers();
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);
  });

  it("SIGTERM: no new turn, the turn in flight is waited for, the watchers are told to stop, and exit is left to the server", async () => {
    const signals = new FakeSignals();
    // Next.js has a listener of its own, which closes the server and exits.
    signals.on("SIGTERM", () => undefined);
    const lines: string[] = [];
    const started = startLongRunning({ env: {}, signals, log: (l) => lines.push(l) });
    const unwatch = vi.fn();
    onShutdown(unwatch);
    fail.add("hold");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toEqual(["pet.sync"]);
    expect(started!.loop!.busy).toBe(true);

    signals.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(shuttingDown()).toBe(true);
    expect(unwatch).toHaveBeenCalledTimes(1);
    expect(lines.at(-1)).toBe("[catch up] stopping: no new turn will start, waiting for the one in flight");
    expect(started!.loop!.stopped).toBe(true);
    // The turn in flight ends; nothing follows it.
    hold.release!();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(turnsOf("pet.sync")).toBe(1);
    expect(started!.loop!.turns).toBe(1);
    expect(signals.exits).toEqual([]);
    // A watcher that starts after shutdown began is stopped at once.
    const late = vi.fn();
    onShutdown(late);
    await vi.advanceTimersByTimeAsync(0);
    expect(late).toHaveBeenCalledTimes(1);
  });

  it("SIGTERM with nobody else listening: stops, then exits by itself", async () => {
    const signals = new FakeSignals();
    startLongRunning({ env: {}, signals, log: () => undefined });
    signals.emit("SIGTERM", "SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(signals.exits).toEqual([0]);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls).toEqual([]);
  });

  it("SIGTERM during a turn that never ends: given up after the grace", async () => {
    const signals = new FakeSignals();
    startLongRunning({ env: {}, signals, log: () => undefined });
    fail.add("hold");
    await vi.advanceTimersByTimeAsync(2_000);
    signals.emit("SIGINT", "SIGINT");
    await vi.advanceTimersByTimeAsync(7_999);
    expect(signals.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals.exits).toEqual([0]);
  });
});
