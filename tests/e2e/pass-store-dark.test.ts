// SPDX-License-Identifier: MIT
// ERC-1155, no file provider (Google only), no capability links: a pass goes
// dark by replaceDownloads, which keeps the serial and has no download seeds.
// `landed` then has nothing random to compare but the dark mark.
import { expect, it } from "vitest";
import { memoryStores, type IssuerStores } from "@erc8426/issuer";
import { issuerOver, person, simulated, SAFE } from "./pass-store-world.js";

function world() {
  const base = memoryStores();
  const meet = { once: null as null | (() => Promise<unknown>) };
  const stores: IssuerStores = {
    ...base,
    passes: {
      ...base.passes,
      create: (r) => base.passes.create!(r),
      replace: async (r, read) => {
        const other = r.dark ? meet.once : null;
        if (other) {
          meet.once = null;
          await other();
        }
        return base.passes.replace!(r, read);
      },
    },
  };
  return { base, meet, stores };
}
const google = (pushed: string[]) => ({
  providers: [{ format: "google", confirmsPush: true as const, acquisitionUrl: async () => "https://pay.google.com/x", notifyUpdate: async (ctx: any) => void pushed.push(ctx.content.voided ? "voided" : ctx.content.title) }],
  actions: {},
  capability: { enabled: false },
  render: ({ serial, dark }: { serial: string; dark?: boolean }) => ({ serial, organizationName: "O", description: "D", title: dark ? "dark" : "live" }),
});

it("the dark write meets a write that changes nothing about the pass: it is done again", async () => {
  const [alice, bob] = [person(), person()];
  const chain = simulated({ holder: alice.address, owners: [] });
  const { base, meet, stores } = world();
  const pushed: string[] = [];
  const w = issuerOver(stores, { ...chain.node(false).options, ...(google(pushed) as any) }, "erc1155");
  const key = `1:${alice.address.toLowerCase()}`;
  expect((await w.claim(alice.address, alice)).status).toBe(200);
  chain.mine({ holder: bob.address });
  meet.once = async () => {
    const r = (await base.passes.get(key))!;
    await base.passes.put({ ...r, updatedAt: r.updatedAt + 1 });
  };
  const did = await w.issuer.checkHoldings(1n);
  expect(meet.once).toBeNull();
  expect({ did: did.dark.length, storedDark: (await base.passes.get(key))!.dark === true, pushed }).toEqual({ did: 1, storedDark: true, pushed: ["dark"] });
});

it("the holder has it back and claims while the loss is written: the live card is not told it is dark", async () => {
  const [alice, bob] = [person(), person()];
  const chain = simulated({ holder: alice.address, owners: [] });
  const { base, meet, stores } = world();
  const pushed: string[] = [];
  let t = Date.now();
  const now = () => t;
  const behind = chain.node(false);
  const w = issuerOver(stores, { ...behind.options, ...(google(pushed) as any), updateRate: {} as never, now }, "erc1155");
  const two = issuerOver(base, { ...chain.node(false).options, ...(google(pushed) as any), updateRate: {} as never, now }, "erc1155");
  const key = `1:${alice.address.toLowerCase()}`;
  expect((await w.claim(alice.address, alice)).status).toBe(200);
  await two.issuer.onPassUpdate(1n);
  chain.mine({ holder: bob.address });
  behind.node.at = chain.head();
  chain.mine({ holder: alice.address });
  let again = 0;
  meet.once = async () => void (again = (await two.claim(alice.address, alice)).status);
  const did = await w.issuer.checkHoldings(1n);
  behind.node.at = null;
  const stored = (await base.passes.get(key))!;
  const atOnce = [...pushed];
  // What brings the card back: a holdings check, or a signal.
  const check = await two.issuer.checkHoldings(1n);
  // A signal a minute later (interval 10 s), content as before.
  t += 60_000;
  await two.issuer.onPassUpdate(1n);
  await two.issuer.updatesSettled();
  expect({ again, dark: did.dark.length, storedDark: stored.dark === true, last: pushed.at(-1) }).toEqual({ again: 200, dark: 0, storedDark: false, last: "live" });
});
