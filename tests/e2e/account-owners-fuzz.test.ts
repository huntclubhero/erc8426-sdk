// SPDX-License-Identifier: MIT
// Random interleavings over a simulated chain: one account with owners, who
// differ by block; four issuer instances over one slow store; each instance has
// a node that may lag or drop a read. Looked for at the end: a live link held
// by somebody who is no owner, and a pass lost while nobody left.
import { expect, it } from "vitest";
import { recoverMessageAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { proofHeaders, type PassFileProvider } from "@erc8426/core";
import { createIssuer, kvStores, memoryKv, VerifierUnavailable, type IssuerStores } from "@erc8426/issuer";

const ACCOUNT = "0x00000000000000000000000000000000000Acc07" as Address;
const CONTRACT = "0x00000000000000000000000000000000000C0117" as Address;
const keys = Array.from({ length: 6 }, () => privateKeyToAccount(generatePrivateKey()));
const preview: PassFileProvider = { format: "preview", passFile: async (ctx) => ({ body: JSON.stringify(ctx.content), contentType: "application/json" }) };

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Setup {
  standard: "erc721" | "erc1155";
  lag: number; // the most blocks a node is behind
  flake: number; // the chance that one signature check gets no answer
  taps: boolean;
}
interface Finding {
  seed: number;
  what: string;
  trace?: string[];
}
const statuses: Record<string, number> = {};
/// Rounds in which nobody who was served ever lost control.
let steady = 0;

async function run(seed: number, s: Setup): Promise<{ findings: Finding[]; served: number; live: number }> {
  const r = rng(seed);
  // owners[b]: who the account accepts in the state of block b.
  const owners: Set<number>[] = [new Set(), new Set([0, 1, 2])];
  const head = () => BigInt(owners.length - 1);
  const pause = () => new Promise<void>((done) => setTimeout(done, r() * 6));
  const kv = memoryKv();
  const trace: string[] = [];
  const short = (v: unknown) => {
    const t = String(v);
    const rec = /"serial":"([^"]{6})/.exec(t);
    if (rec) return `{serial ${rec[1]} issued ${!/"lastIssuedTo":null/.test(t)} block ${/"issuedAtBlock":"(\d+)/.exec(t)?.[1] ?? "-"}}`;
    const row = /^(\d+)\|(0x.{8})/.exec(t);
    return row ? `row(${row[1]},${row[2]})` : t.slice(0, 24);
  };
  const slowFor = (who: string) => Object.fromEntries(
    Object.entries(kv).map(([name, fn]) => [name, typeof fn !== "function" ? fn : async (...args: never[]) => {
      await pause();
      const out = await (fn as (...a: never[]) => Promise<unknown>).apply(kv, args);
      const k = String(args[0]).split(":").slice(3).join(":");
      if (/^pass/.test(k)) trace.push(`${who} ${name} ${k.slice(0, 14)} ${args[1] === undefined ? "" : short(args[1])}${name === "get" ? " -> " + short(out) : name === "setMembers" ? " -> [" + (out as string[]).map(short).join(" ") + "]" : ""}`);
      await pause();
      return out;
    }]),
  ) as unknown as typeof kv;
  const id = s.standard === "erc721" ? 1n : 77n;
  const make = (lag: number, flake: number, store: typeof kv) => {
    const stores: IssuerStores = kvStores(store, { chainId: 31337, contract: CONTRACT });
    const at = () => head() - BigInt(Math.min(lag, owners.length - 2));
    return createIssuer({
      domain: "pass.example",
      baseUrl: "https://pass.example",
      chainId: 31337,
      contract: CONTRACT,
      standard: s.standard,
      mode: "gated",
      repeat: false,
      rateLimit: false as never,
      capability: { enabled: true },
      linkSecret: "review-link-secret-0123456789-0123456789-0123456789",
      stores,
      contractAccounts: {
        readController: async (_account, { blockNumber }) => {
          await pause();
          if (r() < flake) throw new Error("dropped");
          const b = blockNumber ?? at();
          if (b > at()) throw new Error("block not reached");
          return { controller: null, owners: { list: [...owners[Number(b)]!].map((n) => keys[n]!.address), threshold: 1 } };
        },
      },
      chain: { blockNumber: async () => (await pause(), at()), ownerOf: async () => (await pause(), ACCOUNT), balanceOf: async () => (await pause(), 1n) },
      verifier: {
        verify: async ({ message, signature, blockNumber }) => {
          await pause();
          if (r() < flake) throw new VerifierUnavailable("dropped");
          const b = blockNumber ?? at();
          if (b > at()) throw new VerifierUnavailable("block not reached");
          const who = await recoverMessageAddress({ message, signature });
          const n = keys.findIndex((k) => k.address === who);
          return owners[Number(b)]!.has(n);
        },
      },
      providers: [preview],
      actions: { stamp: { description: "S", capability: true, bound: "Idempotent; moves no value", execute: () => ({ ok: true }) } },
      render: ({ serial, links }) => ({ serial, organizationName: "O", description: "D", title: "T", links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })) }),
      onError: () => {},
    });
  };
  const instances = [make(0, s.flake, slowFor("I0")), make(0, s.flake, slowFor("I1")), make(s.lag, s.flake, slowFor("I2")), make(s.lag, s.flake, slowFor("I3"))];
  const health = make(0, 0, kv);
  const served: { who: number; url: string; block: number }[] = [];
  const claim = async (who: number) => {
    const n = Math.floor(r() * instances.length);
    const issuer = instances[n]!;
    const { message } = await issuer.issueChallenge({ tokenId: id, account: ACCOUNT });
    const signature: Hex = await keys[who]!.signMessage({ message });
    const res = await issuer.handler(new Request(issuer.passUri(id), { headers: proofHeaders({ message, signature }) }));
    const said = res.status === 200 ? "200" : `${res.status} ${((await res.json()) as { error: string; message?: string }).error}`;
    statuses[said] = (statuses[said] ?? 0) + 1;
    trace.push(`CLAIM by ${who} on I${n} (${signature.slice(0, 10)}) -> ${said}`);
    if (res.status === 200) served.push({ who, url: ((await res.json()) as { formats: { preview: string } }).formats.preview, block: Number(head()) });
  };
  // Every second round starts from a pass that is already issued.
  if (seed % 2 === 0) {
    const { message } = await health.issueChallenge({ tokenId: id, account: ACCOUNT });
    await health.handler(new Request(health.passUri(id), { headers: proofHeaders({ message, signature: await keys[0]!.signMessage({ message }) }) }));
  }
  const work: Promise<unknown>[] = [];
  for (let step = 0; step < 14; step++) {
    const x = r();
    if (x < 0.62) work.push(claim(Math.floor(r() * 4)));
    else if (x < 0.8 || !s.taps) {
      const next = new Set(owners.at(-1)!);
      const who = Math.floor(r() * 4);
      if (next.has(who) && next.size > 1) next.delete(who);
      else next.add(who);
      owners.push(next);
      trace.push(`BLOCK ${owners.length - 1} owners ${[...next].join(",")}`);
    } else if (served.length > 0) {
      const { url } = served[Math.floor(r() * served.length)]!;
      const issuer = instances[Math.floor(r() * instances.length)]!;
      work.push(issuer.handler(new Request(url)));
    }
    await new Promise((done) => setTimeout(done, r() * 25));
  }
  await Promise.all(work);

  // Quiet now: everyone who was served uses what they hold, on a node at the head.
  const findings: Finding[] = [];
  const status = async (url: string) => (await health.handler(new Request(url))).status;
  let live = 0;
  for (const c of served) {
    if ((await status(c.url)) !== 200) continue;
    live++;
    if (!owners.at(-1)!.has(c.who)) findings.push({ seed, what: "a live link held by someone who is no owner", trace });
  }
  // Nobody loses a pass for nothing: where no owner left, every link that was
  // handed out is the same one and works.
  // Here that is said of all the owners: who of them was served is not known
  // to the issuer, so one who leaves ends the pass whether served or not.
  const grew = owners.slice(2).every((o, n) => [...owners[n + 1]!].every((who) => o.has(who)));
  if (grew) {
    steady++;
    for (const c of served) if ((await status(c.url)) !== 200) findings.push({ seed, what: "a pass lost for nothing", trace });
    if (new Set(served.map((c) => c.url)).size > 1) findings.push({ seed, what: "different links under unchanged control", trace });
  }
  return { findings, served: served.length, live };
}

async function campaign(name: string, s: Setup, rounds: number) {
  const all: Finding[] = [];
  let served = 0;
  let live = 0;
  for (let from = 0; from < rounds; from += 60) {
    const out = await Promise.all(Array.from({ length: Math.min(60, rounds - from) }, (_, i) => run(from + i + 1, s)));
    for (const o of out) {
      all.push(...o.findings);
      served += o.served;
      live += o.live;
    }
  }
  const by: Record<string, number> = {};
  for (const f of all) by[f.what] = (by[f.what] ?? 0) + 1;
  console.error(`FUZZ ${name} ${s.standard}: ${rounds} rounds, ${served} claims served, ${live} live at the end, findings ${JSON.stringify(by)}, seeds ${[...new Set(all.map((f) => f.seed))].slice(0, 8).join(",")}`);
  console.error(`STATUSES so far ${JSON.stringify(statuses)}, steady rounds so far ${steady}`);
  for (const line of all[0]?.trace ? ["TRACE seed " + all[0].seed, ...all[0].trace] : []) process.stderr.write(line + String.fromCharCode(10));
  return all.map(({ seed, what }) => ({ seed, what }));
}

// A few in every run of the suite; FUZZ_ROUNDS=300 for a long one.
const ROUNDS = Number(process.env.FUZZ_ROUNDS ?? 12);
for (const standard of ["erc721", "erc1155"] as const) {
  it(`F1 ${standard}: nodes at the head that always answer`, async () => {
    expect(await campaign("F1", { standard, lag: 0, flake: 0, taps: true }, ROUNDS)).toEqual([]);
  }, 600_000);
  it(`F2 ${standard}: two nodes lag`, async () => {
    expect(await campaign("F2", { standard, lag: 2, flake: 0, taps: true }, ROUNDS)).toEqual([]);
  }, 600_000);
  it(`F3 ${standard}: nodes drop checks`, async () => {
    expect(await campaign("F3", { standard, lag: 0, flake: 0.25, taps: true }, ROUNDS)).toEqual([]);
  }, 600_000);
  it(`F4 ${standard}: lag and drops`, async () => {
    expect(await campaign("F4", { standard, lag: 2, flake: 0.25, taps: true }, ROUNDS)).toEqual([]);
  }, 600_000);
}
