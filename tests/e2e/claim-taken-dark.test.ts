// SPDX-License-Identifier: MIT
// ERC-1155, no capability links, so a pass that
// loses its holding goes dark. The holding left and came back. The holder
// claims through a node at the head, and in the middle of that claim another
// request about the same pass is answered by a node one block behind, which
// (rightly, for its block) takes the pass dark.
//
// pass-store-dark.test.ts has the other order (the claim runs whole before the
// dark write) and that one is right. In this order the holder, whose own read
// at the head found the holding, is told 403 not_owner.
import { expect, it } from "vitest";
import { memoryStores, type IssuerStores } from "@erc8426/issuer";
import { issuerOver, person, simulated } from "./pass-store-world.js";

const google = (pushed: string[]) => ({
  providers: [{ format: "google", confirmsPush: true as const, acquisitionUrl: async () => "https://pay.google.com/x", notifyUpdate: async (ctx: any) => void pushed.push(ctx.content.voided ? "voided" : ctx.content.title) }],
  actions: {},
  capability: { enabled: false },
  render: ({ serial, dark }: { serial: string; dark?: boolean }) => ({ serial, organizationName: "O", description: "D", title: dark ? "dark" : "live" }),
});

it("ERC-1155 (dark): the holder has it back and claims at the head; a node one block behind takes the pass dark in the middle of that claim: the claim is 200, or 503 to try again, and never 403 not_owner", async () => {
  const [alice, bob] = [person(), person()];
  const chain = simulated({ holder: alice.address, owners: [] });
  const base = memoryStores();
  const pushed: string[] = [];
  const key = `1:${alice.address.toLowerCase()}`;

  // The instance whose node is behind.
  const behind = chain.node(false);
  const late = issuerOver(base, { ...behind.options, ...(google(pushed) as any) }, "erc1155");
  // The instance at the head. After its claim has read the record for the
  // first time, the other instance's holdings check runs whole.
  let armed = false;
  let did: { dark: string[] } | undefined;
  const stores: IssuerStores = {
    ...base,
    passes: {
      ...base.passes,
      create: (r) => base.passes.create!(r),
      replace: (r, read) => base.passes.replace!(r, read),
      get: async (k) => {
        const record = await base.passes.get(k);
        if (armed && k === key) {
          armed = false;
          did = await late.issuer.checkHoldings(1n);
        }
        return record;
      },
    },
  };
  const now = issuerOver(stores, { ...chain.node(false).options, ...(google(pushed) as any) }, "erc1155");

  expect((await now.claim(alice.address, alice)).status).toBe(200); // Block 1.
  chain.mine({ holder: bob.address }); // Block 2: the unit leaves.
  behind.node.at = chain.head();
  chain.mine({ holder: alice.address }); // Block 3: it is back.

  armed = true;
  const again = await now.claim(alice.address, alice);
  // The node behind did what its block says: the pass went dark there.
  expect(did?.dark).toHaveLength(1);
  // Alice holds at the head and proved it. She may be told to try again.
  const stored = (await base.passes.get(key))!;
  const retry = await now.claim(alice.address, alice);
  expect({ answered: again.status === 200 || again.status === 503 ? "200 or 503" : `${again.status} ${again.error}`, retry: retry.status }).toEqual({ answered: "200 or 503", retry: 200 });
  // (For the record: what the store held after the first answer, and what the card was told.)
  expect({ dark: stored.dark, datedAt: stored.heldAtBlock ?? stored.issuedAtBlock, pushed }).toBeDefined();
});
