import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { startLoop } from "../lib/loop";

describe("startLoop: one turn at a time, for as long as the process lives", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs the first turn after firstAfterMs and the next everyMs after a turn ends", async () => {
    const starts: number[] = [];
    const loop = startLoop({
      everyMs: 60_000,
      firstAfterMs: 2_000,
      task: async () => {
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 5_000));
      },
    });
    const t0 = Date.now();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(starts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toEqual([t0 + 2_000]);
    expect(loop.busy).toBe(true);
    // The turn takes 5 s; the next is timed from its end, not its start.
    await vi.advanceTimersByTimeAsync(5_000 + 59_999);
    expect(starts).toHaveLength(1);
    expect(loop.turns).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(starts).toEqual([t0 + 2_000, t0 + 67_000]);
    void loop.stop(0);
  });

  it("never overlaps itself, however slow a turn is", async () => {
    let inside = 0;
    let most = 0;
    let started = 0;
    const loop = startLoop({
      everyMs: 1_000,
      task: async () => {
        started += 1;
        inside += 1;
        most = Math.max(most, inside);
        // Far longer than the interval.
        await new Promise((r) => setTimeout(r, 30_000));
        inside -= 1;
      },
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(most).toBe(1);
    // 31 s per round (a second of rest, thirty of work): 19 turns started in ten minutes, not 600.
    expect(started).toBe(20);
    expect(loop.turns).toBe(19);
    void loop.stop(0);
  });

  it("a turn that throws is reported and the loop goes on; nothing is left unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    const errors: string[] = [];
    let n = 0;
    const loop = startLoop({
      everyMs: 1_000,
      onError: (e) => errors.push((e as Error).message),
      task: () => {
        n += 1;
        if (n === 1) throw new Error("thrown at once");
        if (n === 2) return Promise.reject(new Error("rejected later"));
        if (n === 3) throw "not even an Error";
        return undefined;
      },
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(n).toBe(5);
    expect(loop.turns).toBe(5);
    expect(errors).toEqual(["thrown at once", "rejected later", undefined]);
    // A reporter that throws does not stop it either.
    let m = 0;
    const second = startLoop({
      everyMs: 1_000,
      onError: () => {
        throw new Error("the reporter broke");
      },
      task: () => {
        m += 1;
        throw new Error("boom");
      },
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(m).toBe(3);
    vi.useRealTimers();
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);
    await loop.stop(0);
    await second.stop(0);
  });

  it("stop before the first turn: nothing ever runs", async () => {
    const task = vi.fn();
    const loop = startLoop({ everyMs: 1_000, task });
    await loop.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(task).not.toHaveBeenCalled();
    expect(loop.stopped).toBe(true);
  });

  it("stop waits for the turn in flight and no turn starts after it", async () => {
    let started = 0;
    let finished = 0;
    const loop = startLoop({
      everyMs: 1_000,
      task: async () => {
        started += 1;
        await new Promise((r) => setTimeout(r, 3_000));
        finished += 1;
      },
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(started).toBe(1);
    let stopped = false;
    const stopping = loop.stop(10_000).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1_500);
    await stopping;
    expect(finished).toBe(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(1);
    expect(loop.turns).toBe(1);
  });

  it("stop gives a stuck turn up after the grace and still starts no other", async () => {
    let started = 0;
    const loop = startLoop({
      everyMs: 1_000,
      task: () => {
        started += 1;
        return new Promise(() => undefined);
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    let stopped = false;
    const stopping = loop.stop(8_000).then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(7_999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;
    expect(stopped).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(1);
  });

  it("its timer does not hold a process open", () => {
    vi.useRealTimers();
    const unref = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const t = realSetTimeout(fn, ms);
      const original = t.unref.bind(t);
      t.unref = () => {
        unref();
        return original();
      };
      return t;
    }) as unknown as typeof setTimeout);
    const loop = startLoop({ everyMs: 60_000, task: () => undefined });
    spy.mockRestore();
    expect(unref).toHaveBeenCalledTimes(1);
    void loop.stop(0);
  });
});
