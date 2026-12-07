// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Abi, Address } from "viem";
import type { PassContext, PassFileProvider, PassFormatProvider } from "@erc8426/core";
import { createWalletPassClient, WalletPassClientError } from "@erc8426/client";
import { createIssuer, memoryStores, watchTransfers, watchTransfers1155, type CreateIssuerOptions, type Issuer } from "@erc8426/issuer";

import { deploy, eventually, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// A burned token, end to end on a real chain: what its holder's pass, links
///  and URLs become, under both bindings and with and without a watcher.
///
///  ERC-721: `StakingPass.unstake` burns the receipt (a Transfer to the zero
///  address). ERC-1155: `SwapOnRedeemTicket.redeem` burns the caller's live
///  unit, taking the balance to zero.

let chain: Chain;
let deployer: Actor, relayer: Actor;

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

/// A provider that pushes, recording what each installed pass was sent.
function recorder(pushed: PassContext[]): PassFormatProvider {
  return {
    format: "rec",
    confirmsPush: true,
    async acquisitionUrl(ctx: PassContext) {
      return `https://rec.example/${ctx.content.serial}`;
    },
    async notifyUpdate(ctx: PassContext) {
      pushed.push(ctx);
    },
  } as PassFormatProvider;
}

async function refusal(p: Promise<unknown>): Promise<WalletPassClientError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof WalletPassClientError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;

/// A request straight to the issuer with a fresh, correctly signed proof,
///  the way a client that skipped its own chain read would send it. The
///  client library reads `passURI` first and refuses a token that no longer
///  exists by itself, so the issuer's own answer has to be asked for here.
async function proven(base: string, tokenId: bigint, who: Actor, action?: string): Promise<Response> {
  const q = `address=${who.address}${action ? `&action=${action}` : ""}`;
  const challenge = (await (await fetch(`${base}/wallet-pass/${tokenId}/challenge?${q}`)).json()) as { message: string };
  const signature = await who.account.signMessage({ message: challenge.message });
  const headers = { "Wallet-Pass-Proof": Buffer.from(challenge.message, "utf8").toString("base64url"), "Wallet-Pass-Signature": signature };
  if (action === "rotate") return fetch(`${base}/wallet-pass/${tokenId}/rotate`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
  if (action) return fetch(`${base}/wallet-pass/${tokenId}/actions/${action}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}" });
  return fetch(`${base}/wallet-pass/${tokenId}`, { headers });
}
const post = (url: string) => fetch(url, { method: "POST" });

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, relayer] = await Promise.all([newActor(chain), newActor(chain)]);
}, 120_000);

afterAll(async () => {
  await chain?.stop();
});

describe("ERC-721: a burned token", () => {
  interface Staked {
    server: HttpServer;
    issuer: Issuer;
    staking: { address: Address; abi: Abi };
    holder: Actor;
    pushed: PassContext[];
    errors: unknown[];
    client: ReturnType<typeof createWalletPassClient>;
    token: { contract: Address; tokenId: bigint };
    unstake(): Promise<bigint>;
    stop: Array<() => void>;
  }

  /// A fresh staking collection with receipt #1 staked by `holder`.
  async function staked(more: Partial<CreateIssuerOptions> = {}): Promise<Staked> {
    const holder = await newActor(chain);
    const server = await startServer();
    const nfts = await deploy(chain, deployer, "MockERC721", ["Friends", "FRND"]);
    const reward = await deploy(chain, deployer, "MockERC20", ["Reward", "RWD", 18]);
    const staking = await deploy(chain, deployer, "StakingPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, nfts.address, reward.address, 1n]);
    await send(chain, deployer, staking.address, staking.abi, "setActionOperator", [relayer.address, true]);
    await send(chain, deployer, nfts.address, nfts.abi, "mint", [holder.address]);
    await send(chain, holder, nfts.address, nfts.abi, "approve", [staking.address, 1n]);
    await send(chain, holder, staking.address, staking.abi, "stake", [1n]);
    const pushed: PassContext[] = [];
    const errors: unknown[] = [];
    const issuer = createIssuer({
      domain: server.domain,
      baseUrl: server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: staking.address,
      mode: "gated",
      repeat: false,
      updateRate: false,
      stores: memoryStores(),
      linkSecret: "burn-e2e-link-secret-0123456789abcdef0123456789",
      publicClient: chain.publicClient,
      providers: [preview, recorder(pushed)],
      capability: { enabled: true },
      actions: {
        claim: {
          description: "Claim rewards",
          capability: true,
          bound: "At most 24 claims per receipt per day; pays only the receipt's owner; cannot transfer, burn or approve.",
          execute: async () => ({ claimed: true }),
        },
      },
      // Reads the chain, as a real render does: for a token that no longer
      // exists this would throw, so it must never be called for one.
      render: async ({ serial, token: t, links }) => {
        await chain.publicClient.readContract({ ...staking, functionName: "ownerOf", args: [BigInt(t.tokenId)] });
        return {
          serial,
          organizationName: "Staking",
          description: `Receipt ${t.tokenId}`,
          title: `Receipt ${t.tokenId}`,
          links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })),
        };
      },
      onError: (e) => errors.push(e),
      ...more,
    });
    server.setHandler((r) => issuer.handler(r));
    return {
      server,
      issuer,
      staking,
      holder,
      pushed,
      errors,
      client: createWalletPassClient({ publicClient: chain.publicClient }),
      token: { contract: staking.address, tokenId: 1n },
      unstake: async () => (await send(chain, holder, staking.address, staking.abi, "unstake", [1n])).blockNumber,
      stop: [],
    };
  }
  async function close(s: Staked | undefined) {
    for (const stop of s?.stop ?? []) stop();
    await s?.server.close();
  }
  const exists = (s: Staked) =>
    chain.publicClient.readContract({ ...s.staking, functionName: "ownerOf", args: [1n] }).then(
      () => true,
      () => false,
    );

  describe("seen by the transfer watcher", () => {
    let s: Staked;
    let link: string;
    let download: string;
    let serial: string;
    afterAll(() => close(s));

    it("the holder has a pass, a capability link and an acquisition URL", async () => {
      s = await staked();
      s.stop.push(watchTransfers({ client: chain.publicClient, issuer: s.issuer, pollingInterval: 50 }));
      const { manifest } = await s.client.getManifest(s.token, { signer: s.holder.account });
      download = manifest.formats.preview!;
      link = (await s.issuer.capabilityLinksFor(1n)).claim!;
      serial = (await s.issuer.stores.passes.get("1"))!.serial;
      expect((await post(link)).status).toBe(200);
      expect((await fetch(download)).status).toBe(200);
    });

    it("the burn (a Transfer to the zero address) retires the pass: nobody is issued to", async () => {
      await s.unstake();
      expect(await exists(s)).toBe(false);
      await eventually(async () => (await s.issuer.stores.passes.get("1"))!.lastIssuedTo === null);
    });

    it("the capability link and the acquisition URL no longer resolve (404 unknown_capability)", async () => {
      const tap = await post(link);
      expect(tap.status).toBe(404);
      expect(await errorOf(tap)).toBe("unknown_capability");
      const file = await fetch(download);
      expect(file.status).toBe(404);
      expect(await errorOf(file)).toBe("unknown_capability");
      expect(await s.issuer.capabilityLinksFor(1n)).toEqual({});
    });

    it("the installed pass was pushed voided, with no links and content that says the token is gone, and render was never asked", async () => {
      const voided = s.pushed.filter((p) => p.content.voided);
      expect(voided).toHaveLength(1);
      expect(voided[0]!.content).toMatchObject({ serial, voided: true, links: [], title: "No longer exists" });
      expect(voided[0]!.content.primary).toEqual([{ key: "status", label: "STATUS", value: "Burned" }]);
      expect(voided[0]!.owner).toBe(s.holder.address);
      expect(s.errors).toEqual([]);
    });

    it("the client refuses the burned token by itself: passURI reverts, so unknown_capability with no request sent", async () => {
      const e = await refusal(s.client.getManifest(s.token, { signer: s.holder.account }));
      expect(e.code).toBe("unknown_capability");
      expect(e.status).toBeUndefined();
    });

    it("the gated issuer refuses the former holder's own proof: 403 not_owner (a verified proof, nobody entitled)", async () => {
      const res = await proven(s.server.baseUrl, 1n, s.holder);
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toBe("not_owner");
      // With no proof the gated manifest says what it says for any token,
      // and hands out no URL.
      const bare = await fetch(`${s.server.baseUrl}/wallet-pass/1`);
      expect(bare.status).toBe(401);
      const body = (await bare.json()) as { error: string; formats?: unknown };
      expect(body.error).toBe("proof_required");
      expect(body.formats).toBeUndefined();
    });

    it("a rotate request and a signed action for the burned token are refused the same way, and nothing runs", async () => {
      for (const action of ["rotate", "claim"]) {
        const res = await proven(s.server.baseUrl, 1n, s.holder, action);
        expect(res.status).toBe(403);
        expect(await errorOf(res)).toBe("not_owner");
      }
      expect(s.errors).toEqual([]);
    });
  });

  describe("with no watcher: seen by the next request", () => {
    let s: Staked;
    afterAll(() => close(s));

    it("the link is refused (403), the pass is voided by that read, and then nothing resolves (404)", async () => {
      s = await staked();
      const { manifest } = await s.client.getManifest(s.token, { signer: s.holder.account });
      const link = (await s.issuer.capabilityLinksFor(1n)).claim!;
      await s.unstake();
      const first = await post(link);
      expect(first.status).toBe(403);
      expect(await errorOf(first)).toBe("not_owner");
      expect((await s.issuer.stores.passes.get("1"))!.lastIssuedTo).toBeNull();
      expect((await post(link)).status).toBe(404);
      expect((await fetch(manifest.formats.preview!)).status).toBe(404);
      expect(s.pushed.filter((p) => p.content.voided)).toHaveLength(1);
      expect(s.pushed.at(-1)!.content).toMatchObject({ voided: true, links: [], title: "No longer exists" });
      expect(s.errors).toEqual([]);
    }, 60_000);

    it("a download is refused the same way, and a PassUpdate signal voids the pass", async () => {
      await close(s);
      s = await staked();
      const { manifest } = await s.client.getManifest(s.token, { signer: s.holder.account });
      await s.unstake();
      expect((await fetch(manifest.formats.preview!)).status).toBe(403);
      expect((await fetch(manifest.formats.preview!)).status).toBe(404);
      await close(s);

      s = await staked({ renderBurned: ({ serial }) => ({ serial, organizationName: "Staking", description: "Unstaked", title: "Unstaked" }) });
      await s.client.getManifest(s.token, { signer: s.holder.account });
      await s.unstake();
      expect(await s.issuer.onPassUpdate(1n)).toMatchObject({ burned: ["1"] });
      expect(s.pushed.at(-1)!.content).toMatchObject({ voided: true, links: [], title: "Unstaked" });
      expect(s.errors).toEqual([]);
    }, 90_000);
  });

  describe("public configuration", () => {
    let s: Staked;
    afterAll(() => close(s));

    it("the manifest answers 404 unknown_capability for the burned token, and its acquisition URL is retired", async () => {
      s = await staked({ mode: "public", capability: { enabled: false }, actions: {} });
      const before = await fetch(`${s.server.baseUrl}/wallet-pass/1`);
      expect(before.status).toBe(200);
      const manifest = (await before.json()) as { formats: Record<string, string> };
      expect((await fetch(manifest.formats.preview!)).status).toBe(200);
      await s.unstake();
      const after = await fetch(`${s.server.baseUrl}/wallet-pass/1`);
      expect(after.status).toBe(404);
      expect(await errorOf(after)).toBe("unknown_capability");
      // The URL handed out before the burn: refused by its own fresh read,
      // which voids the pass, and gone from then on.
      expect((await fetch(manifest.formats.preview!)).status).toBe(403);
      expect((await fetch(manifest.formats.preview!)).status).toBe(404);
      expect(s.pushed.at(-1)!.content).toMatchObject({ voided: true, title: "No longer exists" });
      // A token that never existed answers the same.
      const never = await fetch(`${s.server.baseUrl}/wallet-pass/999`);
      expect(never.status).toBe(404);
      expect(await errorOf(never)).toBe("unknown_capability");
      expect(s.errors).toEqual([]);
    }, 60_000);
  });
});

describe("ERC-1155: a balance that goes to zero through a burn", () => {
  const ID = 77n;
  let server: HttpServer;
  let issuer: Issuer;
  let ticket: { address: Address; abi: Abi };
  let alice: Actor, bob: Actor;
  let client: ReturnType<typeof createWalletPassClient>;
  const pushed: PassContext[] = [];
  const errors: unknown[] = [];
  const stop: Array<() => void> = [];

  async function setup(watch: boolean) {
    pushed.length = 0;
    errors.length = 0;
    [alice, bob] = await Promise.all([newActor(chain), newActor(chain)]);
    server = await startServer();
    ticket = await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", `${server.baseUrl}/wallet-pass/`, deployer.address]);
    await send(chain, deployer, ticket.address, ticket.abi, "mint", [alice.address, ID, 1n]);
    await send(chain, deployer, ticket.address, ticket.abi, "mint", [bob.address, ID, 1n]);
    issuer = createIssuer({
      domain: server.domain,
      baseUrl: server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: ticket.address,
      standard: "erc1155",
      mode: "gated",
      repeat: false,
      updateRate: false,
      stores: memoryStores(),
      linkSecret: "burn-e2e-link-secret-0123456789abcdef0123456789",
      publicClient: chain.publicClient,
      providers: [preview, recorder(pushed)],
      capability: { enabled: true },
      actions: { stamp: { description: "Stamp", capability: true, bound: "Idempotent; moves no value and no balance", execute: () => ({ stamped: true }) } },
      render: ({ serial, links }) => ({
        serial,
        organizationName: "Tickets",
        description: "Ticket",
        title: "Ticket",
        links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })),
      }),
      onError: (e) => errors.push(e),
    });
    server.setHandler((r) => issuer.handler(r));
    client = createWalletPassClient({ publicClient: chain.publicClient });
    if (watch) stop.push(watchTransfers1155({ client: chain.publicClient, issuer, pollingInterval: 50 }));
  }
  const ticketRef = () => ({ contract: ticket.address, tokenId: ID });
  const recordOf = (who: Actor) => issuer.stores.passes.get(`${ID}:${who.address.toLowerCase()}`);
  const linkOf = async (who: Actor) => (await issuer.capabilityLinksFor(ID, who.address)).stamp!;

  afterAll(async () => {
    for (const s of stop) s();
    await server?.close();
  });

  it("the watcher sees the burn: the account's pass is retired and superseded, the other holder's is untouched", async () => {
    await setup(true);
    const mine = await client.getManifest(ticketRef(), { signer: alice.account });
    await client.getManifest(ticketRef(), { signer: bob.account });
    const aliceLink = await linkOf(alice);
    const bobLink = await linkOf(bob);
    const serial = (await recordOf(alice))!.serial;
    pushed.length = 0;

    await send(chain, alice, ticket.address, ticket.abi, "redeem", [ID]);
    expect(await chain.publicClient.readContract({ ...ticket, functionName: "balanceOf", args: [alice.address, ID] })).toBe(0n);
    await eventually(async () => (await recordOf(alice))!.lastIssuedTo === null);

    expect((await post(aliceLink)).status).toBe(404);
    expect((await fetch(mine.manifest.formats.preview!)).status).toBe(404);
    const gone = pushed.filter((p) => p.content.serial === serial);
    expect(gone.length).toBeGreaterThanOrEqual(1);
    expect(gone.at(-1)!.content).toMatchObject({ voided: true, links: [] });
    expect(gone.at(-1)!.owner).toBe(alice.address);

    // The account that burned is refused (a verified proof from an account
    // that holds none); the id is still served to the account that holds it.
    const e = await refusal(client.getManifest(ticketRef(), { signer: alice.account }));
    expect(e.status).toBe(403);
    expect(e.code).toBe("not_owner");
    expect((await recordOf(bob))!.lastIssuedTo).toBe(bob.address);
    expect(await linkOf(bob)).toBe(bobLink);
    expect((await post(bobLink)).status).toBe(200);
    expect(errors).toEqual([]);
    for (const s of stop.splice(0)) s();
    await server.close();
  }, 60_000);

  it("with no watcher the next tap sees it: refused, retired by that read, then nothing resolves", async () => {
    await setup(false);
    const mine = await client.getManifest(ticketRef(), { signer: alice.account });
    const aliceLink = await linkOf(alice);
    await send(chain, alice, ticket.address, ticket.abi, "redeem", [ID]);
    const first = await post(aliceLink);
    expect([403, 409]).toContain(first.status);
    expect((await recordOf(alice))!.lastIssuedTo).toBeNull();
    expect((await post(aliceLink)).status).toBe(404);
    expect((await fetch(mine.manifest.formats.preview!)).status).toBe(404);
    expect(pushed.at(-1)!.content).toMatchObject({ voided: true, links: [] });
    expect(errors).toEqual([]);
    await server.close();
  }, 60_000);

  it("when the last unit of the id is burned, every account's pass is gone and the id is refused to all", async () => {
    await setup(true);
    await client.getManifest(ticketRef(), { signer: alice.account });
    await client.getManifest(ticketRef(), { signer: bob.account });
    const links = [await linkOf(alice), await linkOf(bob)];
    await send(chain, alice, ticket.address, ticket.abi, "redeem", [ID]);
    await send(chain, bob, ticket.address, ticket.abi, "redeem", [ID]);
    await eventually(async () => (await recordOf(alice))!.lastIssuedTo === null && (await recordOf(bob))!.lastIssuedTo === null);
    for (const link of links) expect((await post(link)).status).toBe(404);
    for (const who of [alice, bob]) {
      // The id no longer exists (no units), so passURI reverts and the
      // client refuses by itself; the issuer, asked directly, refuses the
      // proof of an account that holds none.
      const e = await refusal(client.getManifest(ticketRef(), { signer: who.account }));
      expect(e.code).toBe("unknown_capability");
      const res = await proven(server.baseUrl, ID, who);
      expect(res.status).toBe(403);
      expect(await errorOf(res)).toBe("not_owner");
    }
    expect(errors).toEqual([]);
  }, 60_000);
});
