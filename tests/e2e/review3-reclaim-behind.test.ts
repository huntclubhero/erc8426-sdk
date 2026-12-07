// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Abi, type Address } from "viem";
import type { PassContext, PassFileProvider } from "@erc8426/core";
import { createWalletPassClient, WalletPassClientError, type WalletPassSigner } from "@erc8426/client";
import {
  createIssuer,
  memoryStores,
  publicClientChainReader,
  publicClientSignatureVerifier,
  type ContractAccountsConfig,
  type Issuer,
  type IssuerStores,
  type VerifyMessageClient,
} from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// Review round 3 (reviewer 3): the claim that rotates a pass the account
///  already holds (`contractAccounts.rotateOnReclaim`, and `readController`
///  answering null for a contract account) is held to the block the pass is
///  dated with, like every other request that takes a pass away: another
///  account's claim, the same account's claim under another controller
///  (`readController`), and a rotate request.
///
///  When this file was written (the worktree as of 10:13 on 2026-12-07) it
///  was not: the previous controller's claim, answered by a node behind the
///  sale, superseded the new controller's pass and handed her fresh URLs and
///  a working link, where her rotate request through the same node was
///  refused 503. issuer.ts was changed at 10:25 the same day (a
///  `refuseIfBehind` before both `reclaimRotates` rotations), and these
///  tests now assert the fixed behaviour. With those two lines removed, the
///  claim test below fails for both options.
///
///  The setup is the one of review2-contract-accounts.test.ts "every answer
///  of the request comes from the node behind the sale, the head it names
///  included"; the only difference is the option.

const DAY = 86_400;

let chain: Chain;
let deployer: Actor, operator: Actor;

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

function accountSigner(address: Address, eoa: Actor): WalletPassSigner {
  return { address, signMessage: async ({ message }) => eoa.account.signMessage({ message }) };
}

async function outcome(p: Promise<unknown>): Promise<{ status: number; code?: string }> {
  try {
    await p;
    return { status: 200 };
  } catch (e) {
    if (e instanceof WalletPassClientError) return { status: e.status ?? 0, code: e.code };
    throw e;
  }
}

type Mode = "head" | "unnamed calls from the old block";
let mode: Mode = "head";
let lagAt = 0n;
function answeredBy<P extends { blockNumber?: bigint }>(p: P): P {
  if (mode === "head") return p;
  if (p.blockNumber === undefined) return { ...p, blockNumber: lagAt };
  return p;
}

interface World {
  server: HttpServer;
  issuer: Issuer;
  stores: IssuerStores;
  account: Address;
  alice: Actor;
  bob: Actor;
  client: ReturnType<typeof createWalletPassClient>;
  token: { contract: Address; tokenId: bigint };
  cares(): Promise<number>;
  feedLink(): Promise<string>;
  sellParent(): Promise<void>;
  close(): Promise<void>;
}

/// PetPass; a parent collection whose token 1 Alice owns; a deployed token
///  bound account, bound to it, that owns pet 1. The issuer's reader, its
///  verifier (and its controller reader, where one is set) all sit on one
///  node, which `mode` puts behind the sale.
async function world(contractAccounts: (behind: Parameters<typeof publicClientChainReader>[0]) => ContractAccountsConfig): Promise<World> {
  const [alice, bob] = await Promise.all([newActor(chain), newActor(chain)]);
  const server = await startServer();
  const petPass: { address: Address; abi: Abi } = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  await send(chain, deployer, petPass.address, petPass.abi, "setActionOperator", [operator.address, true]);
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [alice.address]);
  const account = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n])).address);
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [account]);

  const lagging: VerifyMessageClient = {
    verifyMessage: (p) => chain.publicClient.verifyMessage(p),
    getCode: (p) => chain.publicClient.getCode(answeredBy(p) as never),
    call: (p) => chain.publicClient.call(answeredBy(p) as never),
  };
  const behind = {
    chain: { id: chain.publicClient.chain!.id },
    readContract: (p: { blockNumber?: bigint }) => chain.publicClient.readContract(answeredBy(p) as never),
    getBlockNumber: async () => (mode === "head" ? chain.publicClient.getBlockNumber({ cacheTime: 0 }) : lagAt),
  };
  const stores = memoryStores();
  const issuer = createIssuer({
    stores,
    linkSecret: "review3-reclaim-behind-link-secret-0123456789",
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    repeat: false,
    chain: publicClientChainReader(behind),
    verifier: publicClientSignatureVerifier(lagging),
    contractAccounts: contractAccounts(behind),
    providers: [preview],
    capability: { enabled: true },
    render: ({ serial, token: t, links }) => ({
      serial,
      organizationName: "Pets",
      description: `Pet #${t.tokenId}`,
      title: `Pet #${t.tokenId}`,
      links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })),
    }),
    actions: {
      feed: {
        description: "Feed the pet",
        capability: true,
        bound: "At most 4 feeds per pet per window; enforced on chain by BoundedAction; moves no value; cannot transfer, burn or approve.",
        execute: async ({ token: t }) => {
          const receipt = await send(chain, operator, petPass.address, petPass.abi, "feed", [BigInt(t.tokenId)]);
          return { tx: receipt.transactionHash };
        },
      },
    },
    onWarning: () => undefined,
  });
  server.setHandler((r) => issuer.handler(r));
  return {
    server,
    issuer,
    stores,
    account,
    alice,
    bob,
    client: createWalletPassClient({ publicClient: chain.publicClient }),
    token: { contract: petPass.address, tokenId: 1n },
    cares: async () => ((await chain.publicClient.readContract({ ...petPass, functionName: "pet", args: [1n] })) as { cares: number }).cares,
    feedLink: async () => (await issuer.capabilityLinksFor("1")).feed!,
    sellParent: async () => {
      await send(chain, alice, parent.address, parent.abi, "transferFrom", [alice.address, bob.address, 1n]);
    },
    close: () => server.close(),
  };
}

const post = (url: string) => fetch(url, { method: "POST" });

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, operator] = await Promise.all([newActor(chain), newActor(chain)]);
}, 120_000);

afterAll(async () => {
  await chain?.stop();
});

for (const [name, option] of [
  ["contractAccounts.rotateOnReclaim", () => ({ rotateOnReclaim: true })],
  // A reader that does not know this kind of account: null for every account.
  ["contractAccounts.readController answering null (the blunt treatment by itself)", () => ({ readController: async () => null })],
] as const) {
  describe(`review 3: ${name}: the previous controller's claim through a node behind the sale`, () => {
    let w: World;
    let aliceLink: string;
    let bobLink: string;
    let bobDownload: string;
    let serial: string;
    beforeAll(async () => {
      mode = "head";
      w = await world(option);
      await w.client.getManifest(w.token, { signer: accountSigner(w.account, w.alice) });
      aliceLink = await w.feedLink();
      lagAt = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      await w.sellParent();
      // The new controller claims through nodes at the head: the pass is
      // rotated for him and dated after the sale.
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(w.account, w.bob) });
      bobDownload = manifest.formats.preview!;
      bobLink = await w.feedLink();
      serial = (await w.stores.passes.get("1"))!.serial;
    }, 120_000);
    afterAll(async () => {
      mode = "head";
      await w?.close();
    });

    it("the option did its work: Bob's claim rotated, Alice's link is dead, his pass is dated after the sale", async () => {
      expect(bobLink).not.toBe(aliceLink);
      expect((await post(aliceLink)).status).toBe(404);
      const record = (await w.stores.passes.get("1"))!;
      expect(record.datedByRead).toBe(true);
      const dated = [record.issuedAtBlock, record.heldAtBlock].filter((b): b is string => b !== undefined).map((b) => BigInt(b));
      expect(dated.some((b) => b > lagAt)).toBe(true);
    });

    it("at the head, Alice's proof is refused (401): she no longer signs for the account", async () => {
      expect(await outcome(w.client.getManifest(w.token, { signer: accountSigner(w.account, w.alice) }))).toEqual({ status: 401, code: "signature_invalid" });
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
    });

    it("the comparison: her ROTATE request through the node behind the sale is refused as behind (503)", async () => {
      mode = "unnamed calls from the old block";
      const got = await outcome(w.client.rotatePassLinks(w.token, { signer: accountSigner(w.account, w.alice) }));
      mode = "head";
      expect(got).toEqual({ status: 503, code: "read_failed" });
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
    });

    it("her CLAIM through the same node is refused as behind too (503): Bob's pass stands, and she is handed nothing", async () => {
      mode = "unnamed calls from the old block";
      const got = await outcome(w.client.getManifest(w.token, { signer: accountSigner(w.account, w.alice) }));
      mode = "head";
      // Until 10:25 on 2026-12-07 this was { status: 200 }: the pass Bob had
      // installed was superseded, his link and download URL answered 404, and
      // Alice was handed fresh URLs and a link that fed the pet.
      expect(got).toEqual({ status: 503, code: "read_failed" });
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
      const before = await w.cares();
      expect((await post(bobLink)).status).toBe(200);
      expect(await w.cares()).toBe(before + 1);
      expect((await fetch(bobDownload)).status).toBe(200);
      expect(await w.feedLink()).toBe(bobLink);
    });

    it("and Bob's own repeat claim at the head still rotates (the option's cost), so the refusal above is the block test and nothing else", async () => {
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(w.account, w.bob) });
      expect(manifest.formats.preview).not.toBe(bobDownload);
      expect((await w.stores.passes.get("1"))!.serial).not.toBe(serial);
    });
  });
}
