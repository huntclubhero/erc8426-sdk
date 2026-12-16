// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Abi, type Address, type Hex } from "viem";
import type { PassContext, PassFileProvider } from "@erc8426/core";
import { createWalletPassClient, WalletPassClientError, type WalletPassSigner } from "@erc8426/client";
import {
  createIssuer,
  erc6551Controller,
  isContractAccountCode,
  memoryStores,
  publicClientChainReader,
  publicClientSignatureVerifier,
  sameController,
  type ControllerReader,
  type CreateIssuerOptions,
  type Issuer,
  type IssuerStores,
} from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// A pass-bearing token owned by a contract account whose CONTROLLER changes
///  hands while the token never moves.
///
///  The account here has the shape of ERC-6551: it is controlled by whoever
///  owns one token of a parent collection. Alice owns the parent token, so
///  she controls the account, and the account owns pet #1. She claims the
///  pet's pass and holds its capability link. Then she sells the PARENT
///  token to Bob. Pet #1 is still owned by the same account address:
///  `ownerOf` is unchanged and no Transfer of the pet is emitted, so nothing
///  the issuer watches says anything happened. But the person behind the
///  account is now Bob.

const DAY = 86_400;

let chain: Chain;
let deployer: Actor, operator: Actor;

/// A signer that claims the account's address and signs with an EOA: what a
///  wallet in front of a contract account does.
function accountSigner(address: Address, eoa: Actor): WalletPassSigner {
  return { address, signMessage: async ({ message }) => eoa.account.signMessage({ message }) };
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

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

interface World {
  server: HttpServer;
  issuer: Issuer;
  /// Replace the issuer with one built from other options over the same
  ///  contracts, server, stores and link secret: a redeploy of the issuer.
  redeploy(extra: Partial<CreateIssuerOptions>): void;
  stores: IssuerStores;
  carol: Actor;
  petPass: { address: Address; abi: Abi };
  parent: { address: Address; abi: Abi };
  account: { address: Address; abi: Abi };
  alice: Actor;
  bob: Actor;
  client: ReturnType<typeof createWalletPassClient>;
  errors: unknown[];
  token: { contract: Address; tokenId: bigint };
  cares(): Promise<number>;
  feedLink(tokenId?: string): Promise<string>;
  post(url: string): Promise<Response>;
  sellParent(): Promise<void>;
  close(): Promise<void>;
}

/// One collection, one issuer, one parent token owned by Alice, one account
///  bound to it, and pet #1 owned by that account. `extra` is what the
///  scenario adds to the issuer's options.
async function world(extra: Partial<CreateIssuerOptions> = {}): Promise<World> {
  const [alice, bob, carol] = await Promise.all([newActor(chain), newActor(chain), newActor(chain)]);
  const server = await startServer();
  const petPass = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  await send(chain, deployer, petPass.address, petPass.abi, "setActionOperator", [operator.address, true]);
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [alice.address]);
  const deployed = await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n]);
  const account = { ...deployed, address: getAddress(deployed.address) };
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [account.address]);
  // Pet #2 belongs to a plain externally owned account.
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [carol.address]);

  const errors: unknown[] = [];
  const stores = memoryStores();
  const make = (more: Partial<CreateIssuerOptions>) => createIssuer({
    stores,
    linkSecret: "contract-account-control-e2e-link-secret-0123456789",
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    // Requests are re-presented byte for byte on purpose here.
    repeat: false,
    publicClient: chain.publicClient,
    verifier: publicClientSignatureVerifier(chain.publicClient),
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
    ...more,
  });

  const w: World = {
    server,
    issuer: make(extra),
    redeploy(more) {
      w.issuer = make(more);
    },
    stores,
    carol,
    petPass,
    parent,
    account,
    alice,
    bob,
    client: createWalletPassClient({ publicClient: chain.publicClient }),
    errors,
    token: { contract: petPass.address, tokenId: 1n },
    cares: async () => ((await chain.publicClient.readContract({ ...petPass, functionName: "pet", args: [1n] })) as { cares: number }).cares,
    feedLink: async (tokenId = "1") => {
      const links = await w.issuer.capabilityLinksFor(tokenId);
      if (!links.feed) throw new Error("no feed link is issued");
      return links.feed;
    },
    post: (url) => fetch(url, { method: "POST" }),
    sellParent: async () => {
      await send(chain, alice, parent.address, parent.abi, "transferFrom", [alice.address, bob.address, 1n]);
    },
    close: () => server.close(),
  };
  server.setHandler((r) => w.issuer.handler(r));
  return w;
}

const ownerOfPet = (w: World) => chain.publicClient.readContract({ ...w.petPass, functionName: "ownerOf", args: [1n] }) as Promise<Address>;
const controllerOf = (w: World) => chain.publicClient.readContract({ ...w.account, functionName: "owner" }) as Promise<Address>;

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, operator] = await Promise.all([newActor(chain), newActor(chain)]);
}, 120_000);

afterAll(async () => {
  await chain?.stop();
});

describe("contract account whose controller changes, with no option set (the default, and the behaviour of every earlier version)", () => {
  let w: World;
  let aliceLink: string;
  let aliceDownload: string;

  beforeAll(async () => {
    w = await world();
  }, 120_000);
  afterAll(async () => {
    await w?.close();
  });

  it("Alice controls the account, the account owns the pet, and she claims its pass", async () => {
    expect(await ownerOfPet(w)).toBe(w.account.address);
    expect(await controllerOf(w)).toBe(w.alice.address);
    const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(w.account.address, w.alice) });
    aliceDownload = manifest.formats.preview!;
    aliceLink = await w.feedLink();
    const before = await w.cares();
    const fed = await w.post(aliceLink);
    expect(fed.status).toBe(200);
    expect(await w.cares()).toBe(before + 1);
  });

  it("she sells the parent token: the pet does not move, the controller is Bob", async () => {
    await w.sellParent();
    expect(await ownerOfPet(w)).toBe(w.account.address);
    expect(await controllerOf(w)).toBe(w.bob.address);
  });

  it("the signed path follows the controller: Alice's signature for the account is refused", async () => {
    const e = await refusal(w.client.getManifest(w.token, { signer: accountSigner(w.account.address, w.alice) }));
    expect(e.status).toBe(401);
    expect(e.code).toBe("signature_invalid");
  });

  it("but Alice's old capability link still feeds the pet, and her download URL still serves the pass", async () => {
    const before = await w.cares();
    const fed = await w.post(aliceLink);
    expect(fed.status).toBe(200);
    expect(await w.cares()).toBe(before + 1);
    expect((await fetch(aliceDownload)).status).toBe(200);
  });

  it("and Bob's claim rotates nothing: he is served the very links Alice holds", async () => {
    const { manifest } = await w.client.getManifest(w.token, { signer: accountSigner(w.account.address, w.bob) });
    expect(manifest.formats.preview).toBe(aliceDownload);
    expect(await w.feedLink()).toBe(aliceLink);
    // Alice goes on feeding Bob's pet after he claimed.
    const before = await w.cares();
    expect((await w.post(aliceLink)).status).toBe(200);
    expect(await w.cares()).toBe(before + 1);
  });

  it("reported no issuer errors", () => {
    expect(w.errors).toEqual([]);
  });
});

const errorOf = async (res: Response) => ((await res.json()) as { error?: string }).error;
const signerFor = (w: World, who: Actor) => accountSigner(w.account.address, who);

describe("contractAccounts.readController: a controller change is a loss of entitlement", () => {
  describe("seen on the previous controller's next tap", () => {
    let w: World;
    let aliceLink: string;
    let aliceDownload: string;

    beforeAll(async () => {
      w = await world({ contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
    }, 120_000);
    afterAll(async () => {
      await w?.close();
    });

    it("Alice claims, and her link feeds the pet", async () => {
      const { manifest } = await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      aliceDownload = manifest.formats.preview!;
      aliceLink = await w.feedLink();
      expect((await w.post(aliceLink)).status).toBe(200);
      expect((await w.stores.passes.get("1"))!.controller).toBe(w.alice.address);
    });

    it("claiming again under the same controller rotates nothing: her other devices keep their pass", async () => {
      const { manifest } = await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      expect(manifest.formats.preview).toBe(aliceDownload);
      expect(await w.feedLink()).toBe(aliceLink);
      expect((await w.post(aliceLink)).status).toBe(200);
    });

    // Through 0.8.1 this was 403 not_owner. The account still holds the pet:
    // from 0.9.0 the answer is the standard's control_changed, 409.
    it("after she sells the parent token her link is refused (409 control_changed) and nothing runs", async () => {
      await w.sellParent();
      expect(await ownerOfPet(w)).toBe(w.account.address);
      const before = await w.cares();
      const res = await w.post(aliceLink);
      expect(res.status).toBe(409);
      expect(await errorOf(res)).toBe("control_changed");
      expect(await w.cares()).toBe(before);
    });

    it("the pass was retired by that read: the link and the download URL no longer resolve (404)", async () => {
      const again = await w.post(aliceLink);
      expect(again.status).toBe(404);
      expect(await errorOf(again)).toBe("unknown_capability");
      expect((await fetch(aliceDownload)).status).toBe(404);
      const record = (await w.stores.passes.get("1"))!;
      expect(record.lastIssuedTo).toBeNull();
      expect(record.controller).toBeUndefined();
    });

    it("Bob claims as a first claim: new URLs, a link that works, and Alice's stay dead", async () => {
      const { manifest } = await w.client.getManifest(w.token, { signer: signerFor(w, w.bob) });
      expect(manifest.formats.preview).not.toBe(aliceDownload);
      const bobLink = await w.feedLink();
      expect(bobLink).not.toBe(aliceLink);
      const before = await w.cares();
      expect((await w.post(bobLink)).status).toBe(200);
      expect(await w.cares()).toBe(before + 1);
      expect((await fetch(manifest.formats.preview!)).status).toBe(200);
      expect((await w.post(aliceLink)).status).toBe(404);
      expect((await w.stores.passes.get("1"))!.controller).toBe(w.bob.address);
    });

    it("reported no issuer errors", () => {
      expect(w.errors).toEqual([]);
    });
  });

  describe("seen first on the new controller's claim", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    it("Bob's claim rotates before the manifest is returned; Alice's link and download are dead at once", async () => {
      w = await world({ contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
      const first = await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      const aliceLink = await w.feedLink();
      const serial = (await w.stores.passes.get("1"))!.serial;
      await w.sellParent();

      const second = await w.client.getManifest(w.token, { signer: signerFor(w, w.bob) });
      expect(second.manifest.formats.preview).not.toBe(first.manifest.formats.preview);
      const record = (await w.stores.passes.get("1"))!;
      expect(record.serial).not.toBe(serial);
      expect(record.lastIssuedTo).toBe(w.account.address);
      expect(record.controller).toBe(w.bob.address);

      const before = await w.cares();
      expect((await w.post(aliceLink)).status).toBe(404);
      expect((await fetch(first.manifest.formats.preview!)).status).toBe(404);
      expect(await w.cares()).toBe(before);
      expect((await w.post(await w.feedLink())).status).toBe(200);
      expect(w.errors).toEqual([]);
    }, 60_000);
  });

  describe("seen first on a pass update", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    it("PassUpdate after the sale retires the pass and pushes nothing live to the previous controller", async () => {
      w = await world({ contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
      await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      const aliceLink = await w.feedLink();
      await w.sellParent();
      const summary = await w.issuer.onPassUpdate(1n);
      expect(summary.rotated).toEqual(["1"]);
      expect((await w.post(aliceLink)).status).toBe(404);
      expect(w.errors).toEqual([]);
    }, 60_000);
  });

  describe("an externally owned account is left alone", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    it("has no controller, so nothing rotates on its claims and its links keep working", async () => {
      w = await world({ contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
      const pet2 = { contract: w.petPass.address, tokenId: 2n };
      const first = await w.client.getManifest(pet2, { signer: w.carol.account });
      const link = await w.feedLink("2");
      expect((await w.stores.passes.get("2"))!.controller).toBeNull();
      expect((await w.post(link)).status).toBe(200);
      const second = await w.client.getManifest(pet2, { signer: w.carol.account });
      expect(second.manifest.formats.preview).toBe(first.manifest.formats.preview);
      expect(await w.feedLink("2")).toBe(link);
      expect((await w.post(link)).status).toBe(200);
      expect((await fetch(first.manifest.formats.preview!)).status).toBe(200);
      expect(w.errors).toEqual([]);
    }, 60_000);
  });

  describe("a controller that cannot be read is a failed read, never a verdict", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    it("answers 503 with Retry-After on a link, a download and a claim, and takes nothing away", async () => {
      let down = false;
      const real = erc6551Controller(chain.publicClient);
      const readController: ControllerReader = async (account, at) => {
        if (down) throw new Error("rpc unreachable");
        return real(account, at);
      };
      w = await world({ contractAccounts: { readController } });
      const { manifest } = await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      const link = await w.feedLink();

      down = true;
      const before = await w.cares();
      const tap = await w.post(link);
      expect(tap.status).toBe(503);
      expect(await errorOf(tap)).toBe("read_failed");
      expect(tap.headers.get("Retry-After")).toBeTruthy();
      expect((await fetch(manifest.formats.preview!)).status).toBe(503);
      const e = await refusal(w.client.getManifest(w.token, { signer: signerFor(w, w.alice) }));
      expect(e.status).toBe(503);
      expect(e.code).toBe("read_failed");
      expect(await w.cares()).toBe(before);

      down = false;
      expect((await w.post(link)).status).toBe(200);
      expect((await fetch(manifest.formats.preview!)).status).toBe(200);
    }, 60_000);
  });

  describe("a node that lags behind the new controller's claim", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    it("refuses the request it answered, but cannot take the new controller's pass away", async () => {
      // Bob has claimed. Then one request is answered by a node that has not
      // reached the sale: it names an old head and still reads Alice as the
      // controller. That read is from before Bob's pass was issued.
      let lagging = false;
      let oldHead = 0n;
      const realChain = publicClientChainReader(chain.publicClient);
      const real = erc6551Controller(chain.publicClient);
      w = await world({
        chain: { ...realChain, blockNumber: async () => (lagging ? oldHead : realChain.blockNumber!()) },
        contractAccounts: { readController: async (account, at) => (lagging ? w.alice.address : real(account, at)) },
      });
      await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      oldHead = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
      await w.sellParent();
      await w.client.getManifest(w.token, { signer: signerFor(w, w.bob) });
      const bobLink = await w.feedLink();
      const serial = (await w.stores.passes.get("1"))!.serial;

      lagging = true;
      const res = await w.post(bobLink);
      // Not "not_owner": the read is older than Bob's pass.
      expect(res.status).toBe(503);
      lagging = false;

      // Bob's pass is untouched: same serial, same link, and it works.
      expect((await w.stores.passes.get("1"))!.serial).toBe(serial);
      expect(await w.feedLink()).toBe(bobLink);
      expect((await w.post(bobLink)).status).toBe(200);
    }, 60_000);
  });

  describe("turned on over passes that were issued without it", () => {
    let w: World;
    afterAll(async () => {
      await w?.close();
    });

    // Through 0.8.1 such a pass was refused on its next use and retired,
    // once. From 0.9.0 nothing is compared where no read of control is held
    // (the standard: "it compares nothing until after that account's next
    // claim"): the link goes on working, and the account's next claim, where
    // the read begins to be held, is a first claim.
    it("a contract account's pass holds no read of control, so nothing is compared until its next claim, which is a first claim", async () => {
      w = await world();
      await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      const oldLink = await w.feedLink();
      const pet2 = { contract: w.petPass.address, tokenId: 2n };
      await w.client.getManifest(pet2, { signer: w.carol.account });
      const carolLink = await w.feedLink("2");
      expect((await w.stores.passes.get("1"))!.controller).toBeUndefined();

      w.redeploy({ contractAccounts: { readController: erc6551Controller(chain.publicClient) } });
      // Nothing says who controlled the account when the link was issued,
      // and nothing is held to compare with: the link is not refused.
      expect((await w.post(oldLink)).status).toBe(200);
      expect((await w.post(oldLink)).status).toBe(200);
      await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
      expect((await w.post(oldLink)).status).toBe(404);
      expect((await w.post(await w.feedLink())).status).toBe(200);
      // An externally owned account's pass carries over untouched.
      expect((await w.post(carolLink)).status).toBe(200);
      expect(await w.feedLink("2")).toBe(carolLink);
    }, 60_000);
  });
});

describe("contractAccounts.rotateOnReclaim: every proven claim by a contract account rotates", () => {
  let w: World;
  let first: string;
  let second: string;

  beforeAll(async () => {
    w = await world({ contractAccounts: { rotateOnReclaim: true } });
  }, 120_000);
  afterAll(async () => {
    await w?.close();
  });

  it("the cost: the same owner claiming again supersedes the pass she already holds", async () => {
    await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
    first = await w.feedLink();
    expect((await w.post(first)).status).toBe(200);
    const serial = (await w.stores.passes.get("1"))!.serial;
    await w.client.getManifest(w.token, { signer: signerFor(w, w.alice) });
    second = await w.feedLink();
    expect(second).not.toBe(first);
    expect((await w.stores.passes.get("1"))!.serial).not.toBe(serial);
    expect((await w.post(first)).status).toBe(404);
    expect((await w.post(second)).status).toBe(200);
  });

  it("the limit: after the sale, and until Bob claims, Alice's link still works", async () => {
    await w.sellParent();
    expect((await w.post(second)).status).toBe(200);
  });

  it("Bob's claim rotates: he gets new links and Alice's stop resolving", async () => {
    const { manifest } = await w.client.getManifest(w.token, { signer: signerFor(w, w.bob) });
    const bobLink = await w.feedLink();
    expect(bobLink).not.toBe(second);
    expect((await w.post(second)).status).toBe(404);
    expect((await w.post(bobLink)).status).toBe(200);
    expect((await fetch(manifest.formats.preview!)).status).toBe(200);
  });

  it("an externally owned account's claims rotate nothing", async () => {
    const pet2 = { contract: w.petPass.address, tokenId: 2n };
    const a = await w.client.getManifest(pet2, { signer: w.carol.account });
    const link = await w.feedLink("2");
    const b = await w.client.getManifest(pet2, { signer: w.carol.account });
    expect(b.manifest.formats.preview).toBe(a.manifest.formats.preview);
    expect(await w.feedLink("2")).toBe(link);
  });

  it("is refused in the public configuration; an isContractAccount that is not a function is refused too", () => {
    const base = {
      domain: w.server.domain,
      baseUrl: w.server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: w.petPass.address,
      providers: [preview],
      render: () => ({ serial: "s", organizationName: "o", description: "d", title: "t" }),
      stores: memoryStores(),
    };
    expect(() => createIssuer({ ...base, mode: "public", publicClient: chain.publicClient, contractAccounts: { rotateOnReclaim: true } })).toThrow(/gated configuration/);
    expect(() => createIssuer({ ...base, mode: "gated", publicClient: chain.publicClient, contractAccounts: { rotateOnReclaim: true, isContractAccount: true as never } })).toThrow(/isContractAccount/);
    // No code read is needed any more: a contract account is one whose proof its own key did not sign.
    expect(() => createIssuer({ ...base, mode: "gated", chain: publicClientChainReader(chain.publicClient), contractAccounts: { rotateOnReclaim: true } })).not.toThrow();
  });

  it("reported no issuer errors", () => {
    expect(w.errors).toEqual([]);
  });
});

describe("erc6551Controller", () => {
  let w: World;
  beforeAll(async () => {
    w = await world();
  }, 120_000);
  afterAll(async () => {
    await w?.close();
  });

  it("reads the owner of the bound token, and follows it when the token is sold", async () => {
    const read = erc6551Controller(chain.publicClient);
    expect(await read(w.account.address, {})).toBe(w.alice.address);
    const before = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    await w.sellParent();
    expect(await read(w.account.address, {})).toBe(w.bob.address);
    // At a named block: the state of that block.
    expect(await read(w.account.address, { blockNumber: before })).toBe(w.alice.address);
  });

  it("answers null for an externally owned account and for a contract that is not such an account", async () => {
    const read = erc6551Controller(chain.publicClient);
    expect(await read(w.carol.address, {})).toBeNull();
    expect(await read(w.petPass.address, {})).toBeNull();
    const smart = await deploy(chain, deployer, "MockSmartAccount", [w.carol.address]);
    expect(await read(smart.address, {})).toBeNull();
  });

  it("walks to the top of nested accounts, and past maxDepth answers the account at the bound as not followed", async () => {
    // inner is bound to parent #2, which the outer account (bound to parent
    // #1, now Bob's) owns: whoever owns parent #1 controls both.
    await send(chain, deployer, w.parent.address, w.parent.abi, "mint", [w.account.address]);
    const inner = await deploy(chain, deployer, "MockTokenBoundAccount", [w.parent.address, 2n]);
    expect(await erc6551Controller(chain.publicClient)(inner.address, {})).toBe(w.bob.address);
    // Through 0.8.1 this threw. The holder of the one token followed, and no word on who controls it.
    expect(await erc6551Controller(chain.publicClient, { maxDepth: 0 })(inner.address, {})).toEqual({ controller: w.account.address, followed: false });
  });

  it("throws when the node gives no answer, and when the bound token lives on a chain it has no client for", async () => {
    const dead = { chain: { id: chain.publicClient.chain!.id }, readContract: async () => Promise.reject(new Error("socket hang up")) };
    await expect(erc6551Controller(dead)(w.account.address, {})).rejects.toThrow(/socket hang up/);
    await expect(erc6551Controller(chain.publicClient, { chainId: 999_999 })(w.account.address, {})).rejects.toThrow(/no client/);
    expect(() => erc6551Controller({ readContract: async () => null })).toThrow(/chain id/);
  });

  it("isContractAccountCode: code is a contract account, no code and an EIP-7702 delegation are not", () => {
    expect(isContractAccountCode(undefined)).toBe(false);
    expect(isContractAccountCode("0x")).toBe(false);
    expect(isContractAccountCode(`0xef0100${"ab".repeat(20)}` as Hex)).toBe(false);
    expect(isContractAccountCode("0x6080604052")).toBe(true);
    // 0xef0100 followed by anything but exactly 20 bytes is not a delegation.
    expect(isContractAccountCode(`0xef0100${"ab".repeat(21)}` as Hex)).toBe(true);
  });

  it("sameController: an unrecorded controller matches only an account that has none", () => {
    const a = w.alice.address;
    expect(sameController(undefined, null)).toBe(true);
    expect(sameController(undefined, a)).toBe(false);
    expect(sameController(null, null)).toBe(true);
    expect(sameController(null, a)).toBe(false);
    expect(sameController(a, null)).toBe(false);
    expect(sameController(a, a.toLowerCase() as Address)).toBe(true);
    expect(sameController(a, w.bob.address)).toBe(false);
  });
});

describe("ERC-1155 binding: the same change, one record per id and account", () => {
  const ID = 77n;
  let server: HttpServer;
  let ticket: { address: Address; abi: Abi };
  let account: { address: Address; abi: Abi };
  let parent: { address: Address; abi: Abi };
  let alice: Actor, bob: Actor, dave: Actor;
  let client: ReturnType<typeof createWalletPassClient>;
  const stamped: Address[] = [];
  const errors: unknown[] = [];

  async function setup(contractAccounts: CreateIssuerOptions["contractAccounts"]): Promise<Issuer> {
    stamped.length = 0;
    errors.length = 0;
    [alice, bob, dave] = await Promise.all([newActor(chain), newActor(chain), newActor(chain)]);
    server = await startServer();
    ticket = await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", `${server.baseUrl}/wallet-pass/`, deployer.address]);
    parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
    await send(chain, deployer, parent.address, parent.abi, "mint", [alice.address]);
    const deployed = await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n]);
    account = { ...deployed, address: getAddress(deployed.address) };
    await send(chain, deployer, ticket.address, ticket.abi, "mint", [account.address, ID, 1n]);
    await send(chain, deployer, ticket.address, ticket.abi, "mint", [dave.address, ID, 1n]);
    const issuer = createIssuer({
      domain: server.domain,
      baseUrl: server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: ticket.address,
      standard: "erc1155",
      mode: "gated",
      repeat: false,
      capability: { enabled: true },
      linkSecret: "contract-account-control-e2e-link-secret-0123456789",
      stores: memoryStores(),
      publicClient: chain.publicClient,
      providers: [preview],
      actions: {
        stamp: {
          description: "Stamp the card",
          capability: true,
          bound: "Idempotent; moves no value and no balance",
          execute: ({ account: who }) => {
            stamped.push(who);
            return { stamped: true };
          },
        },
      },
      render: ({ serial, links }) => ({
        serial,
        organizationName: "Members",
        description: "Membership",
        title: "Member",
        links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })),
      }),
      onError: (e) => errors.push(e),
      ...(contractAccounts ? { contractAccounts } : {}),
    });
    server.setHandler((r) => issuer.handler(r));
    client = createWalletPassClient({ publicClient: chain.publicClient });
    return issuer;
  }
  const membership = () => ({ contract: ticket.address, tokenId: ID });
  const linkOf = async (issuer: Issuer, who: Address) => (await issuer.capabilityLinksFor(ID, who)).stamp!;
  const post = (url: string) => fetch(url, { method: "POST" });
  const sell = () => send(chain, alice, parent.address, parent.abi, "transferFrom", [alice.address, bob.address, 1n]);

  afterAll(async () => {
    await server?.close();
  });

  it("with no option: the previous controller's link still acts for the account after the sale", async () => {
    const issuer = await setup(undefined);
    await client.getManifest(membership(), { signer: accountSigner(account.address, alice) });
    const link = await linkOf(issuer, account.address);
    await sell();
    expect((await post(link)).status).toBe(200);
    await client.getManifest(membership(), { signer: accountSigner(account.address, bob) });
    expect(await linkOf(issuer, account.address)).toBe(link);
    expect((await post(link)).status).toBe(200);
    await server.close();
  }, 60_000);

  it("readController: the account's pass is retired on the tap; another holder of the id is untouched", async () => {
    const issuer = await setup({ readController: erc6551Controller(chain.publicClient) });
    await client.getManifest(membership(), { signer: accountSigner(account.address, alice) });
    await client.getManifest(membership(), { signer: dave.account });
    const aliceLink = await linkOf(issuer, account.address);
    const daveLink = await linkOf(issuer, dave.address);
    expect((await post(aliceLink)).status).toBe(200);
    await sell();
    const count = stamped.length;
    expect((await post(aliceLink)).status).toBe(409);
    expect((await post(aliceLink)).status).toBe(404);
    expect(stamped.length).toBe(count);
    expect((await post(daveLink)).status).toBe(200);
    expect(await linkOf(issuer, dave.address)).toBe(daveLink);

    await client.getManifest(membership(), { signer: accountSigner(account.address, bob) });
    const bobLink = await linkOf(issuer, account.address);
    expect(bobLink).not.toBe(aliceLink);
    expect((await post(bobLink)).status).toBe(200);
    expect((await issuer.stores.passes.get(`${ID}:${account.address.toLowerCase()}`))!.controller).toBe(bob.address);
    expect(errors).toEqual([]);
    await server.close();
  }, 60_000);

  it("readController: the new controller's claim retires the old pass first, and a pass update retires it too", async () => {
    let issuer = await setup({ readController: erc6551Controller(chain.publicClient) });
    const first = await client.getManifest(membership(), { signer: accountSigner(account.address, alice) });
    const aliceLink = await linkOf(issuer, account.address);
    await sell();
    const second = await client.getManifest(membership(), { signer: accountSigner(account.address, bob) });
    expect(second.manifest.formats.preview).not.toBe(first.manifest.formats.preview);
    expect((await post(aliceLink)).status).toBe(404);
    expect((await fetch(first.manifest.formats.preview!)).status).toBe(404);
    expect((await post(await linkOf(issuer, account.address))).status).toBe(200);
    expect(errors).toEqual([]);
    await server.close();

    issuer = await setup({ readController: erc6551Controller(chain.publicClient) });
    await client.getManifest(membership(), { signer: accountSigner(account.address, alice) });
    await client.getManifest(membership(), { signer: dave.account });
    const link = await linkOf(issuer, account.address);
    await sell();
    const summary = await issuer.onPassUpdate(ID);
    expect(summary.rotated).toEqual([`${ID}:${account.address}`]);
    expect((await post(link)).status).toBe(404);
    expect((await post(await linkOf(issuer, dave.address))).status).toBe(200);
    expect(errors).toEqual([]);
    await server.close();
  }, 90_000);

  it("rotateOnReclaim: the new controller's claim rotates the account's pass and nobody else's", async () => {
    const issuer = await setup({ rotateOnReclaim: true });
    await client.getManifest(membership(), { signer: accountSigner(account.address, alice) });
    await client.getManifest(membership(), { signer: dave.account });
    const aliceLink = await linkOf(issuer, account.address);
    const daveLink = await linkOf(issuer, dave.address);
    await sell();
    await client.getManifest(membership(), { signer: accountSigner(account.address, bob) });
    expect((await post(aliceLink)).status).toBe(404);
    expect((await post(await linkOf(issuer, account.address))).status).toBe(200);
    await client.getManifest(membership(), { signer: dave.account });
    expect(await linkOf(issuer, dave.address)).toBe(daveLink);
    expect((await post(daveLink)).status).toBe(200);
    expect(errors).toEqual([]);
  }, 60_000);
});
