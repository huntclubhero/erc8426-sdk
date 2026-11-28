// The rate per pass under random schedules: bursts of signals for one pass,
// handled by several instances on one store that answers slowly and, now and
// then, very slowly. After the last signal and a quiet time, the newest
// state must show on the pass on every platform, and nothing may be owed.
//
// What it is for: an update that is put off, or cut short, must not depend
// on any one process or on the order two instances' store calls land in.
// The deployments it models: two long-running instances; a serverless host
// where every signal is a function of its own that stops when it has
// answered, with a cron that sweeps once a minute; and the same where each
// function also waits for its own timers (`after(updatesSettled)`).
//
// RATE_SIM_RUNS sets how many schedules each model is run for (a handful by
// default, so the suite stays quick), and RATE_SIM_OUT names a file the
// counts are written to.
import { writeFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PassContent, PassContext } from "@erc8426/core";
import { memoryStores, type IssuerProvider, type IssuerStores, type PassRecord } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, issuePassTo, newSigner } from "./helpers.js";

const RUNS = Number(process.env.RATE_SIM_RUNS ?? 6);
const out: Record<string, unknown> = {};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
});
afterEach(() => {
  vi.useRealTimers();
});
afterAll(() => {
  const path = process.env.RATE_SIM_OUT;
  if (path) writeFileSync(path, JSON.stringify(out, null, 2));
});

/// A small seeded generator (mulberry32), so a schedule can be run again.
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/// Let the work under way get on: turns of the event loop, each behind a
/// digest of its own, which the work's own digests finish ahead of.
async function breathe(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await crypto.subtle.digest("SHA-256", new Uint8Array(1));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

type Model = "two long-running instances" | "serverless, a cron sweep only" | "serverless, after(updatesSettled) and a cron sweep";

interface Outcome {
  seed: number;
  state: number;
  google: number;
  apple: number;
  owed: number;
  renders: number;
  pushes: number;
  warnings: number;
}

/// One schedule. `tail` is the share of store calls that take 80 to 300 ms
/// (the rest take 1 to 20 ms).
async function run(seed: number, model: Model, tail: number): Promise<Outcome> {
  let ids = 0;
  const r = rng(seed);
  const chain = new FakeChain();
  chain.clock = () => Date.now();
  const base = memoryStores({ now: () => Date.now() });
  let latency = false;
  const lat = () => (!latency ? 0 : r() < tail ? 80 + r() * 220 : 1 + r() * 19);
  const sleep = (ms: number) => (ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve());
  let state = 0;
  const card = { google: 0, apple: 0 };
  let renders = 0;
  let pushes = 0;
  let warnings = 0;

  const instance = () => {
    const self = { dead: false, id: ++ids };
    // Every call takes its time, half before it lands and half after, and
    // a function that has stopped makes none.
    const slowly = async <T>(call: () => Promise<T>): Promise<T> => {
      if (self.dead) throw new Error("this instance has stopped");
      const l = lat();
      await sleep(l / 2);
      const value = await call();
      await sleep(l / 2);
      if (self.dead) throw new Error("this instance has stopped");
      return value;
    };
    const stores: IssuerStores = {
      ...base,
      passes: {
        ...base.passes,
        get: (key: string) => slowly(() => base.passes.get(key)),
        put: (record: PassRecord) => slowly(() => base.passes.put(record)),
        owe: (key: string, mark: string) => slowly(() => base.passes.owe!(key, mark)),
        owedMarks: (key: string) => slowly(() => base.passes.owedMarks!(key)),
        settleOwed: (key: string, marks: string[]) => slowly(() => base.passes.settleOwed!(key, marks)),
        owed: () => slowly(() => base.passes.owed!()),
      },
    };
    const provider = (format: "google" | "apple"): IssuerProvider =>
      ({
        format,
        confirmsPush: true,
        ...(format === "google"
          ? { acquisitionUrl: async () => "https://pay.google.com/gp/v/save/x" }
          : { passFile: async (ctx: PassContext) => ({ body: new TextEncoder().encode(ctx.content.serial), contentType: "application/vnd.apple.pkpass" }) }),
        async notifyUpdate(ctx: PassContext) {
          if (self.dead) throw new Error("this instance has stopped");
          const l = latency ? 20 + r() * 200 : 0;
          await sleep(l / 2);
          pushes++;
          card[format] = Number(ctx.content.primary?.[0]?.value);
          await sleep(l / 2);
        },
      }) as IssuerProvider;
    const h = buildHarness({
      chain,
      now: () => Date.now(),
      stores,
      providers: [provider("google"), provider("apple")],
      onWarning: () => void warnings++,
      render: (ctx): PassContent => {
        renders++;
        return { serial: ctx.serial, organizationName: "Example", description: "live", title: "Pet", primary: [{ key: "state", label: "STATE", value: String(state) }] };
      },
    });
    return { ...h, chain, self };
  };

  const setup = instance();
  await issuePassTo(setup, newSigner());
  setup.self.dead = true;
  latency = true;

  const serverless = model !== "two long-running instances";
  const long = serverless ? [] : [instance(), instance()];
  const signals = 5 + Math.floor(r() * 8);
  let at = 0;
  for (let i = 0; i < signals; i++) {
    // Bursts: half the gaps are under 60 ms, the rest up to 6 s.
    at += r() < 0.5 ? r() * 60 : r() * 6000;
    setTimeout(() => {
      state++;
      const inst = serverless ? instance() : long[r() < 0.5 ? 0 : 1]!;
      void inst.issuer
        .onPassUpdate(TOKEN_ID)
        .catch(() => undefined)
        .then(async () => {
          if (model === "serverless, after(updatesSettled) and a cron sweep") await inst.issuer.updatesSettled().catch(() => undefined);
          if (serverless) inst.self.dead = true;
        });
    }, at);
  }
  const end = at + 240_000;
  if (serverless) {
    for (let t = 60_000; t < end; t += 60_000) {
      setTimeout(() => {
        const inst = instance();
        void inst.issuer
          .sendOwed()
          .catch(() => undefined)
          .then(() => inst.issuer.updatesSettled().catch(() => undefined))
          .then(() => (inst.self.dead = true));
      }, t);
    }
  }
  for (let t = 0; t < at + 2_000; t += 20) {
    await vi.advanceTimersByTimeAsync(20);
    await breathe(2);
  }
  for (let t = at + 2_000; t < end; t += 500) {
    await vi.advanceTimersByTimeAsync(500);
    await breathe(3);
  }
  latency = false;
  const owed = (await base.passes.owed!()).reduce((n, pass) => n + pass.marks.length, 0);
  return { seed, state, google: card.google, apple: card.apple, owed, renders, pushes, warnings };
}

describe("the rate per pass: random schedules of signals over instances that share one slow store", () => {
  const latencies = [
    ["every store call takes 1 to 20 ms", 0],
    ["8% of store calls take 80 to 300 ms", 0.08],
    ["25% of store calls take 80 to 300 ms", 0.25],
  ] as const;
  const models: Model[] = ["two long-running instances", "serverless, a cron sweep only", "serverless, after(updatesSettled) and a cron sweep"];
  for (const [named, tail] of latencies) {
    for (const model of models) {
      it(`${model}; ${named}: the newest state is on the pass after every one of ${RUNS} schedules, and nothing is owed`, async () => {
        const stale: Outcome[] = [];
        const owed: Outcome[] = [];
        let warned = 0;
        let renders = 0;
        let pushes = 0;
        let signals = 0;
        for (let n = 1; n <= RUNS; n++) {
          const o = await run(n * 7919 + Math.round(tail * 100), model, tail);
          renders += o.renders;
          pushes += o.pushes;
          signals += o.state;
          if (o.warnings > 0) warned++;
          if (o.google !== o.state || o.apple !== o.state) stale.push(o);
          if (o.owed > 0) owed.push(o);
        }
        out[`${model}; ${named}`] = { schedules: RUNS, signals, renders, pushes, stale: stale.length, leftOwed: owed.length, schedulesThatWarned: warned, examples: [...stale, ...owed].slice(0, 5) };
        expect(stale).toEqual([]);
        expect(owed).toEqual([]);
      }, 3_600_000);
    }
  }
});
