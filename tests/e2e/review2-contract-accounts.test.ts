// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  concatHex,
  encodeDeployData,
  getAddress,
  getContractAddress,
  keccak256,
  serializeErc6492Signature,
  toHex,
  type Abi,
  type Address,
  type Hex,
} from "viem";
import type { PassContext, PassFileProvider } from "@erc8426/core";
import { createWalletPassClient, WalletPassClientError, type WalletPassSigner } from "@erc8426/client";
import {
  createIssuer,
  erc6551Controller,
  memoryStores,
  publicClientChainReader,
  publicClientSignatureVerifier,
  type CreateIssuerOptions,
  type Issuer,
  type IssuerStores,
  type VerifyMessageClient,
} from "@erc8426/issuer";

import { artifact, deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// Review round 2 (2026-12-07): contract accounts whose controller changes.
///  Regression tests for what was fixed, tests of the limits that are
///  documented, and (marked OPEN, assertions marked BAD) what is still open.

const DAY = 86_400;
/// The deterministic CREATE2 deployer anvil predeploys: calldata is salt
///  followed by init code.
const CREATE2_DEPLOYER: Address = "0x4e59b44847b379578588920ca78fbf26c0b4956c";

let chain: Chain;
let deployer: Actor, operator: Actor;

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

function accountSigner(address: Address, eoa: Actor, wrap: (signature: Hex) => Hex = (s) => s): WalletPassSigner {
  return { address, signMessage: async ({ message }) => wrap(await eoa.account.signMessage({ message })) };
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

interface World {
  server: HttpServer;
  issuer: Issuer;
  stores: IssuerStores;
  petPass: { address: Address; abi: Abi };
  parent: { address: Address; abi: Abi };
  alice: Actor;
  bob: Actor;
  client: ReturnType<typeof createWalletPassClient>;
  errors: unknown[];
  token: { contract: Address; tokenId: bigint };
  cares(): Promise<number>;
  feedLink(): Promise<string>;
  sellParent(): Promise<void>;
  close(): Promise<void>;
}

/// PetPass, a parent collection whose token #1 Alice owns, and pet #1 minted
///  to `petOwner(parent)`. The issuer is built by `options`.
async function world(petOwner: (parent: Address) => Promise<Address>, options: () => Partial<CreateIssuerOptions>): Promise<World> {
  const [alice, bob] = await Promise.all([newActor(chain), newActor(chain)]);
  const server = await startServer();
  const petPass = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  await send(chain, deployer, petPass.address, petPass.abi, "setActionOperator", [operator.address, true]);
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [alice.address]);
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [await petOwner(parent.address)]);

  const errors: unknown[] = [];
  const stores = memoryStores();
  const issuer = createIssuer({
    stores,
    linkSecret: "review2-contract-accounts-link-secret-0123456789",
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    repeat: false,
    publicClient: chain.publicClient,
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
    onError: (e) => errors.push(e),
    onWarning: () => undefined,
    ...options(),
  });
  server.setHandler((r) => issuer.handler(r));
  return {
    server,
    issuer,
    stores,
    petPass,
    parent,
    alice,
    bob,
    client: createWalletPassClient({ publicClient: chain.publicClient }),
    errors,
    token: { contract: petPass.address, tokenId: 1n },
    cares: async () => ((await chain.publicClient.readContract({ ...petPass, functionName: "pet", args: [1n] })) as { cares: number }).cares,
    feedLink: async () => {
      const links = await issuer.capabilityLinksFor("1");
      if (!links.feed) throw new Error("no feed link is issued");
      return links.feed;
    },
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

/// A token bound account that is NOT DEPLOYED: only its address exists, it
///  owns the pet, and whoever owns the bound token signs for it through
///  ERC-6492. `erc6551Controller` cannot ask it for `token()` (no code), so
///  it reads null. With the issuer's own verifier and `contractAccounts`
///  set, such an account is not heard at all. These tests are for an issuer that
///  passes its own, permissive verifier.
describe("an undeployed token bound account, with a verifier of the issuer's own that hears ERC-6492", () => {
  let salt: Hex;
  let initCode: Hex;
  let tba: Address;
  const wrap = (signature: Hex) => serializeErc6492Signature({ address: CREATE2_DEPLOYER, data: concatHex([salt, initCode]), signature });
  const counterfactual = (name: string) => async (parent: Address) => {
    salt = keccak256(toHex(`review2-counterfactual-tba-${name}`));
    initCode = encodeDeployData({ ...artifact("MockTokenBoundAccount"), args: [parent, 1n] });
    tba = getAddress(getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt, bytecode: initCode }));
    return tba;
  };

  describe("contractAccounts.readController: erc6551Controller", () => {
    let w: World;
    let aliceLink: string;
    let aliceDownload: string;
    beforeAll(async () => {
      w = await world(counterfactual("read"), () => ({
        contractAccounts: { readController: erc6551Controller(chain.publicClient) },
        verifier: publicClientSignatureVerifier(chain.publicClient),
      }));
    }, 120_000);
    afterAll(async () => {
      await w?.close();
    });

    it("Alice owns the bound token and claims through ERC-6492; the reader has no controller for an account with no code", async () => {
      expect(await chain.publicClient.getCode({ address: tba })).toBeUndefined();
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(tba, w.alice, wrap) });
      aliceDownload = manifest.formats.preview!;
      aliceLink = await w.feedLink();
      expect((await post(aliceLink)).status).toBe(200);
      expect((await w.stores.passes.get("1"))!.controller).toBeNull();
    });

    it("the cost: a contract account whose controller reads null rotates on every proven claim, so her repeat claim supersedes the pass she holds", async () => {
      const serial = (await w.stores.passes.get("1"))!.serial;
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(tba, w.alice, wrap) });
      expect((await w.stores.passes.get("1"))!.serial).not.toBe(serial);
      expect((await post(aliceLink)).status).toBe(404);
      aliceDownload = manifest.formats.preview!;
      aliceLink = await w.feedLink();
      expect((await post(aliceLink)).status).toBe(200);
    });

    it("she sells the bound token to Bob: her signature for the account is refused", async () => {
      await w.sellParent();
      expect(await chain.publicClient.getCode({ address: tba })).toBeUndefined();
      const e = await refusal(w.client.getManifest(w.token, { signer: accountSigner(tba, w.alice, wrap) }));
      expect(e.status).toBe(401);
      expect(e.code).toBe("signature_invalid");
    });

    it("DOCUMENTED LIMIT: until Bob claims, Alice's link and download go on working, and a pass update retires nothing", async () => {
      const before = await w.cares();
      expect((await post(aliceLink)).status).toBe(200);
      expect(await w.cares()).toBe(before + 1);
      expect((await fetch(aliceDownload)).status).toBe(200);
      expect((await w.issuer.onPassUpdate(1n)).rotated).toEqual([]);
    });

    it("Bob's claim rotates: he gets new URLs and a new link, and Alice's stop resolving", async () => {
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(tba, w.bob, wrap) });
      expect(manifest.formats.preview).not.toBe(aliceDownload);
      const bobLink = await w.feedLink();
      expect(bobLink).not.toBe(aliceLink);
      const before = await w.cares();
      expect((await post(aliceLink)).status).toBe(404);
      expect((await fetch(aliceDownload)).status).toBe(404);
      expect(await w.cares()).toBe(before);
      expect((await post(bobLink)).status).toBe(200);
      expect((await fetch(manifest.formats.preview!)).status).toBe(200);
      expect(w.errors).toEqual([]);
    });
  });

  describe("contractAccounts.rotateOnReclaim", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    it("the new controller's verified claim rotates (no code read is needed to know it is a contract account), and the previous controller's link is dead after it", async () => {
      w = await world(counterfactual("reclaim"), () => ({
        contractAccounts: { rotateOnReclaim: true },
        verifier: publicClientSignatureVerifier(chain.publicClient),
      }));
      const first = await w.client.getManifest(w.token, { signer: accountSigner(tba, w.alice, wrap) });
      const aliceLink = await w.feedLink();
      await w.sellParent();
      const second = await w.client.getManifest(w.token, { signer: accountSigner(tba, w.bob, wrap) });
      expect(second.manifest.formats.preview).not.toBe(first.manifest.formats.preview);
      expect(await w.feedLink()).not.toBe(aliceLink);
      const before = await w.cares();
      expect((await post(aliceLink)).status).toBe(404);
      expect((await fetch(first.manifest.formats.preview!)).status).toBe(404);
      expect(await w.cares()).toBe(before);
      expect((await post(await w.feedLink())).status).toBe(200);
      expect(w.errors).toEqual([]);
    }, 60_000);
  });
});

/// The signature check of a contract account and a node that lags behind a
///  change of control.
///
///  A lagging node is simulated on the verifier's client: a call that names
///  NO block is answered from the block before the sale (what a node that
///  has not reached the sale says at its own head). A call that names a
///  block is, in the first topology, answered truthfully (another node,
///  which has that block, took it), and in the second refused with the
///  node's own error for a block it has not reached.
describe("a signature check answered by a node behind the sale", () => {
  type Mode = "head" | "unnamed calls from the old block" | "the node errors beyond its head";
  let mode: Mode = "head";
  let lagAt = 0n;
  const lagging: VerifyMessageClient = {
    verifyMessage: (p) => chain.publicClient.verifyMessage(p),
    getCode: (p) => chain.publicClient.getCode(answeredBy(p) as never),
    call: (p) => chain.publicClient.call(answeredBy(p) as never),
  };
  function answeredBy<P extends { blockNumber?: bigint }>(p: P): P {
    if (mode === "head") return p;
    if (p.blockNumber === undefined) return { ...p, blockNumber: lagAt };
    if (mode === "the node errors beyond its head" && p.blockNumber > lagAt) {
      // Asked of the real node at a block it has not reached: its own error.
      return { ...p, blockNumber: p.blockNumber + 1_000_000n };
    }
    return p;
  }
  const deployedAccount = (set: (account: Address) => void) => async (parent: Address) => {
    const account = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent, 1n])).address);
    set(account);
    return account;
  };

  describe("on a claim (the reader names the block the claim is admitted at)", () => {
    let w: World;
    let account: Address;
    let serial: string;
    beforeAll(async () => {
      mode = "head";
      w = await world(
        deployedAccount((a) => (account = a)),
        () => ({ contractAccounts: { readController: erc6551Controller(chain.publicClient) }, verifier: publicClientSignatureVerifier(lagging) }),
      );
      await w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) });
      serial = (await w.stores.passes.get("1"))!.serial;
      lagAt = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      await w.sellParent();
    }, 120_000);
    afterAll(async () => {
      mode = "head";
      await w?.close();
    });

    it("the lag is real in the simulation: asked with no block, the old node still validates Alice", async () => {
      mode = "unnamed calls from the old block";
      const message = "a message";
      const signature = await w.alice.account.signMessage({ message });
      expect(await publicClientSignatureVerifier(lagging).verify({ address: account, message, signature })).toBe(true);
      mode = "head";
      expect(await publicClientSignatureVerifier(lagging).verify({ address: account, message, signature })).toBe(false);
    });

    it("the previous controller's proof is refused (401): the signature is checked again at the admitted block, where she no longer signs for the account", async () => {
      mode = "unnamed calls from the old block";
      const e = await refusal(w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) }));
      mode = "head";
      expect(e.status).toBe(401);
      expect(e.code).toBe("signature_invalid");
      const record = (await w.stores.passes.get("1"))!;
      expect(record.serial).toBe(serial);
      expect(record.controller).toBe(w.alice.address);
    });

    it("a node that cannot answer at the admitted block makes it a failed read (503), not an acceptance", async () => {
      mode = "the node errors beyond its head";
      const e = await refusal(w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) }));
      mode = "head";
      expect(e.status).toBe(503);
      expect(e.code).toBe("read_failed");
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
    });

    it("and the new controller claims as before", async () => {
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(account, w.bob) });
      expect(manifest.formats.preview).toBeTruthy();
      expect((await w.stores.passes.get("1"))!.controller).toBe(w.bob.address);
    });
  });

  /// A signed action and a rotate request admit no block, so the floor asks
  ///  the reader for a head and checks the signature again there.
  describe("on a signed action and a rotate request (the reader names a head for the second check)", () => {
    let w: World;
    let account: Address;
    let bobLink: string;
    let bobDownload: string;
    let serial: string;
    beforeAll(async () => {
      mode = "head";
      w = await world(
        deployedAccount((a) => (account = a)),
        () => ({ contractAccounts: { readController: erc6551Controller(chain.publicClient) }, verifier: publicClientSignatureVerifier(lagging) }),
      );
      await w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) });
      lagAt = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      await w.sellParent();
      const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(account, w.bob) });
      bobDownload = manifest.formats.preview!;
      bobLink = await w.feedLink();
      serial = (await w.stores.passes.get("1"))!.serial;
    }, 120_000);
    afterAll(async () => {
      mode = "head";
      await w?.close();
    });

    it("a signed action by the previous controller is refused: 401 when another node answers at the named head, 503 when the lagging node cannot", async () => {
      const before = await w.cares();
      mode = "unnamed calls from the old block";
      const refused = await refusal(w.client.signedAction({ token: w.token, action: "feed", signer: accountSigner(account, w.alice) }));
      mode = "the node errors beyond its head";
      const failed = await refusal(w.client.signedAction({ token: w.token, action: "feed", signer: accountSigner(account, w.alice) }));
      mode = "head";
      expect(refused.status).toBe(401);
      expect(refused.code).toBe("signature_invalid");
      expect(failed.status).toBe(503);
      expect(failed.code).toBe("read_failed");
      expect(await w.cares()).toBe(before);
    });

    it("a rotate request by the previous controller is refused the same way, and the new controller's pass is untouched", async () => {
      mode = "unnamed calls from the old block";
      const refused = await refusal(w.client.rotatePassLinks(w.token, { signer: accountSigner(account, w.alice) }));
      mode = "the node errors beyond its head";
      const failed = await refusal(w.client.rotatePassLinks(w.token, { signer: accountSigner(account, w.alice) }));
      mode = "head";
      expect(refused.status).toBe(401);
      expect(refused.code).toBe("signature_invalid");
      expect(failed.status).toBe(503);
      expect(failed.code).toBe("read_failed");
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
      expect((await post(bobLink)).status).toBe(200);
      expect((await fetch(bobDownload)).status).toBe(200);
    });

    it("the new controller's own signed action and rotate request go through", async () => {
      const before = await w.cares();
      expect((await w.client.signedAction({ token: w.token, action: "feed", signer: accountSigner(account, w.bob) })).status).toBe(200);
      expect(await w.cares()).toBe(before + 1);
      expect((await w.client.rotatePassLinks(w.token, { signer: accountSigner(account, w.bob) })).status).toBe(200);
      expect((await w.stores.passes.get("1"))!.serial).not.toBe(serial);
      expect(w.errors).toEqual([]);
    });
  });

  /// authorize.ts: "What this does not close: ... a reader that names no
  ///  head at all (`blockTag` "safe" or "finalized", or a ChainReader with no
  ///  `blockNumber`), where the signature is checked once, at the verifier's
  ///  own tag."
  describe("DOCUMENTED LIMIT: a reader that names no head", () => {
    afterAll(() => {
      mode = "head";
    });

    it("one stale answer still vouches for the previous controller: her claim is accepted, and she is handed links issued under the new controller's name", async () => {
      mode = "head";
      let account!: Address;
      const { blockNumber: _none, ...reader } = publicClientChainReader(chain.publicClient);
      const v = await world(
        deployedAccount((a) => (account = a)),
        () => ({ chain: reader, contractAccounts: { readController: erc6551Controller(chain.publicClient) }, verifier: publicClientSignatureVerifier(lagging) }),
      );
      try {
        await v.client.getManifest(v.token, { signer: accountSigner(account, v.alice) });
        const oldLink = await v.feedLink();
        lagAt = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
        await v.sellParent();

        mode = "unnamed calls from the old block";
        const got = await v.client.getManifest(v.token, { signer: accountSigner(account, v.alice) });
        mode = "head";
        const record = (await v.stores.passes.get("1"))!;
        expect(record.controller).toBe(v.bob.address);
        const newLink = await v.feedLink();
        expect(newLink).not.toBe(oldLink);
        const before = await v.cares();
        expect((await post(newLink)).status).toBe(200);
        expect(await v.cares()).toBe(before + 1);
        expect((await fetch(got.manifest.formats.preview!)).status).toBe(200);
      } finally {
        await v.close();
      }
    }, 90_000);
  });

  /// Every answer of a request from the node behind the sale: its plain
  ///  reads, and the head it names (its own, old one), at which the second
  ///  signature check is then taken.
  ///
  ///  authorize.ts: "What this does not close: a head that is itself named
  ///  by a node behind the change (the check is then taken in that node's
  ///  past, as every read of this request may be: the lag the spec accepts
  ///  as a wider transfer window)".
  describe("every answer of the request comes from the node behind the sale, the head it names included", () => {
    let w: World;
    let account: Address;
    let bobLink: string;
    let serial: string;
    beforeAll(async () => {
      mode = "head";
      // The issuer's reader and its controller reader on the same node as the verifier.
      const behind = {
        chain: { id: chain.publicClient.chain!.id },
        readContract: (p: { blockNumber?: bigint }) => chain.publicClient.readContract(answeredBy(p) as never),
        getBlockNumber: async () => (mode === "head" ? chain.publicClient.getBlockNumber({ cacheTime: 0 }) : lagAt),
      };
      w = await world(
        deployedAccount((a) => (account = a)),
        () => ({ chain: publicClientChainReader(behind), contractAccounts: { readController: erc6551Controller(behind) }, verifier: publicClientSignatureVerifier(lagging) }),
      );
      await w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) });
      lagAt = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      await w.sellParent();
      // The new controller claims through nodes at the head: his pass is dated after the sale.
      await w.client.getManifest(w.token, { signer: accountSigner(account, w.bob) });
      bobLink = await w.feedLink();
      serial = (await w.stores.passes.get("1"))!.serial;
      expect(BigInt((await w.stores.passes.get("1"))!.issuedAtBlock!)).toBeGreaterThan(lagAt);
    }, 120_000);
    afterAll(async () => {
      mode = "head";
      await w?.close();
    });

    it("a CLAIM by the previous controller is held to the block the pass is dated with: refused as behind (503), nothing taken", async () => {
      mode = "unnamed calls from the old block";
      const e = await refusal(w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) }));
      mode = "head";
      expect(e.status).toBe(503);
      expect(e.code).toBe("read_failed");
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
    });

    it("DOCUMENTED LIMIT: a signed action by the previous controller runs (the wider transfer window)", async () => {
      const before = await w.cares();
      mode = "unnamed calls from the old block";
      const { status } = await w.client.signedAction({ token: w.token, action: "feed", signer: accountSigner(account, w.alice) });
      mode = "head";
      expect(status).toBe(200);
      expect(await w.cares()).toBe(before + 1);
    });

    /// A rotate request takes a pass as a claim does (the installed pass is
    ///  superseded, its links die), so it is held to the block the pass is
    ///  dated with as a claim is. (Through 0.6 it was not: the proof the
    ///  claim route refused as behind was granted the rotation. The same for
    ///  a plain account that sold its token: see review2-controller.test.ts.)
    it("a ROTATE request by the previous controller is held to it too: refused as behind (503), and the new controller's pass stands", async () => {
      mode = "unnamed calls from the old block";
      const e = await refusal(w.client.rotatePassLinks(w.token, { signer: accountSigner(account, w.alice) }));
      mode = "head";
      expect(e.status).toBe(503);
      expect(e.code).toBe("read_failed");
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
      expect((await post(bobLink)).status).toBe(200);
    });

    it("and the new controller rotates his own pass through nodes at the head", async () => {
      expect((await w.client.rotatePassLinks(w.token, { signer: accountSigner(account, w.bob) })).status).toBe(200);
      expect((await w.stores.passes.get("1"))!.serial).not.toBe(serial);
    });
  });
});

/// The controller check on the DOWNLOAD route, when a download is the first
///  request to see the change.
describe("the download is the first request after the sale", () => {
  let w: World;
  let account: Address;
  afterAll(async () => {
    await w?.close();
  });

  // 403 not_owner through 0.8.1. The account still holds: control_changed, 409.
  it("answers 409 control_changed, retires the pass, and then 404", async () => {
    w = await world(
      async (parent) => {
        account = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent, 1n])).address);
        return account;
      },
      () => ({ contractAccounts: { readController: erc6551Controller(chain.publicClient) } }),
    );
    const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(account, w.alice) });
    expect((await fetch(manifest.formats.preview!)).status).toBe(200);
    await w.sellParent();
    const res = await fetch(manifest.formats.preview!);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("control_changed");
    expect((await fetch(manifest.formats.preview!)).status).toBe(404);
    expect((await w.stores.passes.get("1"))!.lastIssuedTo).toBeNull();
  }, 60_000);
});
