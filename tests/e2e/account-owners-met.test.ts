// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { concat, createPublicClient, createWalletClient, custom, encodeAbiParameters, encodeFunctionData, getAddress, hashMessage, hashTypedData, http, keccak256, pad, parseAbi, toHex, zeroAddress, type Abi, type Address, type Hex, type PublicClient } from "viem";
import type { PassContext, PassFileProvider, SupersededReason } from "@erc8426/core";
import { createWalletPassClient, type WalletPassSigner } from "@erc8426/client";
import { contractAccountController, createIssuer, erc6551Controller, kvStores, memoryKv, memoryStores, publicClientChainReader, publicClientSignatureVerifier, type AccountControl, type ControllerReader, type CreateIssuerOptions, type Issuer, type IssuerStores, type PassRecord } from "@erc8426/issuer";

import { ROOT, deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";
import { SAFE_CODE } from "./safe.js";
import { createRequire } from "node:module";
import { testRedis } from "./redis.js";

/// `contractAccountController`: the issuer reads who the owners of a Safe are
///  (and who controls a token bound account) and ends a pass when somebody who
///  may have been served it could no longer claim it. Real HTTP, a real chain,
///  token bound accounts, and Safe 1.4.1 with the bytecode deployed on mainnet.

let chain: Chain;
let deployer: Actor;
const opened: HttpServer[] = [];

beforeAll(async () => {
  chain = await startAnvil();
  deployer = await newActor(chain);
  for (const c of Object.values(SAFE_CODE)) await chain.testClient.setCode({ address: c.address, bytecode: c.code });
}, 120_000);
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
});
afterAll(async () => {
  await chain?.stop();
  await testRedis?.close();
});

const preview: PassFileProvider = { format: "preview", notifyUpdate: async () => {}, passFile: async (ctx: PassContext) => ({ body: JSON.stringify(ctx.content), contentType: "application/json" }) };

// ---- Safe 1.4.1 ----
const safeAbi = parseAbi([
  "function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)",
  "function createProxyWithNonce(address singleton,bytes initializer,uint256 salt) returns (address)",
  "function addOwnerWithThreshold(address owner,uint256 threshold)",
  "function removeOwner(address prev,address owner,uint256 threshold)",
  "function enableModule(address module)",
  "function changeThreshold(uint256 threshold)",
  "function getOwners() view returns (address[])",
  "function disableModule(address prev,address module)",
  "function setFallbackHandler(address handler)",
  "function execTransactionFromModule(address to,uint256 value,bytes data,uint8 operation) returns (bool)",
]);
const exec = async (from: Address, to: Address, functionName: string, args: unknown[]) => {
  await chain.testClient.setBalance({ address: from, value: 10n ** 20n });
  await chain.testClient.impersonateAccount({ address: from });
  const w = createWalletClient({ account: from, chain: chain.publicClient.chain!, transport: http(chain.rpcUrl) });
  const r = await chain.publicClient.waitForTransactionReceipt({ hash: await w.writeContract({ address: to, abi: safeAbi as Abi, functionName, args }) });
  if (r.status !== "success") throw new Error(`${functionName} reverted`);
};
/// SignMessageLib 1.4.1, as Safe publishes it.
const SIGN_LIB = "0xd53cd0aB83D845Ac265BE939c57F53AD838012c9" as const;
const signLib = () => chain.testClient.setCode({ address: SIGN_LIB, bytecode: (createRequire(import.meta.url)("@safe-global/safe-contracts/build/artifacts/contracts/libraries/SignMessageLib.sol/SignMessageLib.json") as { deployedBytecode: Hex }).deployedBytecode });
/// A fallback handler that says yes to every isValidSignature (the magic value, whatever it is asked).
const YES_HANDLER = "0x00000000000000000000000000000000000e5e5e" as const;
const yesHandler = () => chain.testClient.setCode({ address: YES_HANDLER, bytecode: "0x631626ba7e60e01b60005260206000f3" });
const FIRST = "0x0000000000000000000000000000000000000001" as const;
let salt = 0n;
interface Safe {
  address: Address;
  remove(owner: Actor, threshold?: bigint): Promise<void>;
  add(owner: Actor): Promise<void>;
  enableModule(module: Address): Promise<void>;
  threshold(n: bigint): Promise<void>;
  /// What SignMessageLib writes for a message the Safe approves on chain.
  approve(message: string): Promise<void>;
  by(...owners: Actor[]): WalletPassSigner;
}
async function newSafe(owners: Actor[]): Promise<Safe> {
  const initializer = encodeFunctionData({ abi: safeAbi, functionName: "setup", args: [owners.map((o) => o.address), 1n, zeroAddress, "0x", SAFE_CODE.handler141.address, zeroAddress, 0n, zeroAddress] });
  const { result, request } = await chain.publicClient.simulateContract({ account: deployer.account, address: SAFE_CODE.factory141.address, abi: safeAbi, functionName: "createProxyWithNonce", args: [SAFE_CODE.safe141.address, initializer, ++salt] });
  await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.writeContract(request as never) });
  const address = getAddress(result);
  await chain.testClient.setBalance({ address, value: 10n ** 20n });
  await chain.testClient.impersonateAccount({ address });
  // The Safe's own calls to itself, which is what its owners execute.
  const self = createWalletClient({ account: address, chain: chain.publicClient.chain!, transport: http(chain.rpcUrl) });
  const exec = async (functionName: string, args: unknown[]) => {
    const receipt = await chain.publicClient.waitForTransactionReceipt({ hash: await self.writeContract({ address, abi: safeAbi as Abi, functionName, args }) });
    if (receipt.status !== "success") throw new Error(`${functionName} reverted`);
  };
  const hashFor = (message: string) => ({ domain: { chainId: chain.publicClient.chain!.id, verifyingContract: address }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: hashMessage(message) } }) as const;
  return {
    address,
    async remove(owner, threshold = 1n) {
      const list = (await chain.publicClient.readContract({ address, abi: safeAbi, functionName: "getOwners" })) as readonly Address[];
      const i = list.findIndex((o) => o.toLowerCase() === owner.address.toLowerCase());
      await exec("removeOwner", [i === 0 ? FIRST : list[i - 1], owner.address, threshold]);
    },
    add: (owner) => exec("addOwnerWithThreshold", [owner.address, 1n]),
    enableModule: (module) => exec("enableModule", [module]),
    threshold: (n) => exec("changeThreshold", [n]),
    async approve(message) {
      const slot = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }], [hashTypedData(hashFor(message)), 7n]));
      await chain.testClient.setStorageAt({ address, index: slot, value: pad(toHex(1n)) });
      await chain.testClient.mine({ blocks: 1 });
    },
    by: (...signers) => ({
      address,
      signMessage: async ({ message }) => concat(await Promise.all([...signers].sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1)).map((o) => o.account.signTypedData(hashFor(message))))),
    }),
  };
}

// ---- A token bound account ----
interface Bound {
  address: Address;
  sell(from: Actor, to: Actor): Promise<void>;
  by(who: Actor): WalletPassSigner;
}
const REFERENCE = JSON.parse(readFileSync(join(ROOT, "tests", "e2e", "erc6551-reference.built.json"), "utf8")) as Record<"account" | "registry", { abi: Abi; bytecode: Hex }>;
/// The ERC-6551 reference account, made by the reference registry, bound to a
///  token `owner` holds. `owner` may be a contract.
async function newReferenceBound(owner: Address): Promise<Address> {
  const put = async (a: { abi: Abi; bytecode: Hex }) => (await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.deployContract({ ...a, args: [] }) })).contractAddress!;
  const [implementation, registry] = [await put(REFERENCE.account), await put(REFERENCE.registry)];
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [owner]);
  const args = [implementation, pad("0x0"), BigInt(chain.publicClient.chain!.id), parent.address, 1n];
  await send(chain, deployer, registry, REFERENCE.registry.abi, "createAccount", args);
  return getAddress((await chain.publicClient.readContract({ address: registry, abi: REFERENCE.registry.abi, functionName: "account", args })) as Address);
}
async function newBound(owner: Actor): Promise<Bound> {
  const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
  await send(chain, deployer, parent.address, parent.abi, "mint", [owner.address]);
  const address = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n])).address);
  return {
    address,
    sell: async (from, to) => void (await send(chain, from, parent.address, parent.abi, "transferFrom", [from.address, to.address, 1n])),
    by: (who) => ({ address, signMessage: async ({ message }) => who.account.signMessage({ message }) }),
  };
}

// ---- The issuer ----
type Standard = "erc721" | "erc1155";
interface World {
  issuer: Issuer;
  stores: IssuerStores;
  acted: Address[];
  errors: unknown[];
  operations: string[];
  redeploy(more: Partial<CreateIssuerOptions>): void;
  /// Serve the requests from two issuers in turn, over the one store.
  twoInstances(more: Partial<CreateIssuerOptions>): void;
  claim(signer: WalletPassSigner): Promise<{ link: string; download: string }>;
  tap(link: string): Promise<number>;
  record(): Promise<PassRecord>;
  /// The owners stored with the pass.
  stored(): Promise<string[]>;
  /// What the cards that were superseded were told, oldest first.
  told: SupersededReason[];
  update(): Promise<unknown>;
}
async function world(standard: Standard, holder: Address, extra: Partial<CreateIssuerOptions>, stores = memoryStores()): Promise<World> {
  const server = await startServer();
  opened.push(server);
  const id = standard === "erc721" ? 1n : 77n;
  const collection =
    standard === "erc721"
      ? await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, 259_200n])
      : await deploy(chain, deployer, "SwapOnRedeemTicket", ["https://meta.example/{id}.json", `${server.baseUrl}/wallet-pass/`, deployer.address]);
  await send(chain, deployer, collection.address, collection.abi, "mint", standard === "erc721" ? [holder] : [holder, id, 1n]);
  const acted: Address[] = [];
  const errors: unknown[] = [];
  const operations: string[] = [];
  const told: SupersededReason[] = [];
  const make = (more: Partial<CreateIssuerOptions>) =>
    createIssuer({
      domain: server.domain,
      baseUrl: server.baseUrl,
      chainId: chain.publicClient.chain!.id,
      contract: collection.address,
      standard,
      mode: "gated",
      repeat: false,
      capability: { enabled: true },
      linkSecret: "account-owners-e2e-link-secret-0123456789-0123456789",
      stores,
      publicClient: chain.publicClient,
      providers: [preview],
      actions: { stamp: { description: "Stamp", capability: true, bound: "Idempotent; moves no value", execute: ({ account }) => (acted.push(account), { ok: true }) } },
      render: ({ serial, links, supersededReason }) => (supersededReason && told.push(supersededReason), { serial, organizationName: "O", description: "D", title: "T", links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })) }),
      onError: (e, ctx) => (errors.push(e), operations.push(ctx.operation)),
      ...more,
    });
  const client = createWalletPassClient({ publicClient: chain.publicClient });
  const key = standard === "erc721" ? "1" : `${id}:${holder.toLowerCase()}`;
  const w: World = {
    issuer: make(extra),
    stores,
    acted,
    errors,
    operations,
    redeploy: (more) => void (w.issuer = make(more)),
    twoInstances(more) {
      const both = [make(more), make(more)];
      let n = 0;
      server.setHandler((request) => both[n++ % 2]!.handler(request));
    },
    async claim(signer) {
      const { manifest } = await client.getManifest({ contract: collection.address, tokenId: id }, { signer });
      return { link: (await w.issuer.capabilityLinksFor(id, holder)).stamp!, download: manifest.formats.preview! };
    },
    tap: async (link) => (await fetch(link, { method: "POST" })).status,
    record: async () => (await stores.passes.get(key))!,
    stored: async () => ((await w.record()).owners?.list ?? []).map((o) => o.toLowerCase()).sort(),
    told,
    update: () => w.issuer.onPassUpdate(id),
  };
  server.setHandler((r) => w.issuer.handler(r));
  return w;
}
const status = (p: Promise<unknown>) => p.then(() => 200, (e: { status?: number }) => e.status ?? String(e));
const actors = (n: number) => Promise.all(Array.from({ length: n }, () => newActor(chain)));
/// The option, made for each issuer: the chain is there only once a test runs.
const owners = (client: PublicClient = chain.publicClient) => ({ contractAccounts: { readController: contractAccountController(client) } });

/// An issuer whose every read is taken in the state of an old block while
///  `node.behind` names one, as a node that has not caught up answers.
function lagging() {
  const node = { behind: null as bigint | null, down: false };
  const reader = publicClientChainReader(chain.publicClient);
  const verifier = publicClientSignatureVerifier(chain.publicClient, { counterfactual: false });
  const control = contractAccountController(chain.publicClient);
  const at = (block?: bigint) => (node.behind !== null && (block === undefined || block > node.behind) ? node.behind : block);
  const named = (block?: bigint) => (at(block) === undefined ? {} : { blockNumber: at(block)! });
  const readController: ControllerReader = async (account, { blockNumber }) => {
    if (node.down) throw new Error("no answer");
    return control(account, named(blockNumber));
  };
  const options: Partial<CreateIssuerOptions> = {
    chain: { ...reader, blockNumber: async () => node.behind ?? reader.blockNumber!(), ownerOf: (t, b) => reader.ownerOf(t, at(b)), balanceOf: (t, a, b) => reader.balanceOf!(t, a, at(b)) },
    verifier: { verify: (i) => verifier.verify({ ...i, ...named(i.blockNumber) }) },
    contractAccounts: { readController },
  };
  return { node, options };
}


// Somebody who became an owner after the last claim, and the other cases a
// reader of the thread named: what the issuer does in each, on Safe 1.4.1.

describe.each(["erc721", "erc1155"] as const)("owners met after the last claim, %s", (standard) => {
  it("an owner added after the last claim taps the link and is removed: the pass ends", async () => {
    const [a, b, c] = await actors(3);
    const safe = await newSafe([a!, c!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    expect(await w.stored()).toHaveLength(2);
    await safe.add(b!);
    expect(await w.tap(card.link)).toBe(200);
    // Met on that tap: they count from here on.
    expect(await w.stored()).toContain(b!.address.toLowerCase());
    await safe.remove(b!);
    expect(await w.tap(card.link)).toBe(403);
    expect((await fetch(card.download)).status).toBe(404);
    expect((await w.claim(safe.by(a!))).link).not.toBe(card.link);
    expect(w.told).toEqual(["reset"]);
    expect(w.errors).toEqual([]);
  }, 60_000);

  it("met on a download of the pass file as on a tap", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    expect((await fetch(card.download)).status).toBe(200);
    expect(await w.stored()).toContain(b!.address.toLowerCase());
    await safe.remove(b!);
    expect(await w.tap(card.link)).toBe(403);
  }, 60_000);

  it("met on a pass update, with no tap by anybody", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    await w.update();
    expect(await w.stored()).toContain(b!.address.toLowerCase());
    await safe.remove(b!);
    expect(await w.tap(card.link)).toBe(403);
    expect(w.errors).toEqual([]);
  }, 60_000);

  it("an owner arrives with a lower threshold (2 to 1), taps, and the threshold goes back up: the pass ends", async () => {
    const [a, b, c] = await actors(3);
    const safe = await newSafe([a!, c!]);
    await safe.threshold(2n);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!, c!));
    await safe.add(b!); // addOwnerWithThreshold(b, 1)
    expect(await w.tap(card.link)).toBe(200);
    expect((await w.record()).owners?.threshold).toBe(1);
    await safe.threshold(2n);
    expect(await status(w.claim(safe.by(b!)))).toBe(401);
    expect(await w.tap(card.link)).toBe(403);
  }, 60_000);

  it("a lower threshold alone brings nobody new: nothing is stored, and raising it back ends nothing", async () => {
    const [a, c] = await actors(2);
    const safe = await newSafe([a!, c!]);
    await safe.threshold(2n);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!, c!));
    await safe.threshold(1n);
    expect(await w.tap(card.link)).toBe(200);
    expect((await w.record()).owners?.threshold).toBe(2);
    await safe.threshold(2n);
    expect(await w.tap(card.link)).toBe(200);
    expect((await w.claim(safe.by(a!, c!))).link).toBe(card.link);
  }, 60_000);

  it("an owner who is added and stays: nobody loses anything, and the same links are served", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    expect(await w.tap(card.link)).toBe(200);
    expect(await w.tap(card.link)).toBe(200);
    expect((await w.claim(safe.by(b!))).link).toBe(card.link);
    expect((await w.claim(safe.by(a!))).link).toBe(card.link);
    expect(w.told).toEqual([]);
  }, 60_000);

  it("the read that would store the new owner fails: the tap is served, nothing ends, and the next tap stores them", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    const real = contractAccountController(chain.publicClient);
    let failNamed = true;
    // The read at a named block (the one that stores) gets no answer; the one a tap is checked with does.
    const readController: ControllerReader = async (account, o) => {
      if (failNamed && o.blockNumber !== undefined) throw new Error("no answer");
      return real(account, o);
    };
    const w = await world(standard, safe.address, { contractAccounts: { readController } });
    failNamed = false;
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    failNamed = true;
    expect(await w.tap(card.link)).toBe(200);
    expect(await w.stored()).not.toContain(b!.address.toLowerCase());
    expect(w.errors).toHaveLength(1);
    expect(w.operations).toEqual(["owners:met"]);
    failNamed = false;
    expect(await w.tap(card.link)).toBe(200);
    expect(await w.stored()).toContain(b!.address.toLowerCase());
  }, 60_000);

  it("a reader that names no head (blockTag safe): the new owner is stored all the same", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    // anvil answers "safe" from 32 blocks under the head.
    const settle = () => chain.testClient.mine({ blocks: 40 });
    const w = await world(standard, safe.address, { blockTag: "safe", contractAccounts: { readController: contractAccountController(chain.publicClient, { blockTag: "safe" }) } });
    await settle();
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    await settle();
    expect(await w.tap(card.link)).toBe(200);
    expect(await w.stored()).toContain(b!.address.toLowerCase());
    await safe.remove(b!);
    await settle();
    expect(await w.tap(card.link)).toBe(403);
    expect(w.errors).toEqual([]);
  }, 60_000);

  it("the request's read finds a new owner who is gone at the head, where the threshold is lower: nothing is stored", async () => {
    const [a, c, y] = await actors(3);
    const safe = await newSafe([a!, c!]);
    await safe.threshold(2n);
    const real = contractAccountController(chain.publicClient);
    let behind: AccountControl | null = null;
    // A read that names no block is answered by a node one change behind.
    const readController: ControllerReader = async (account, o) => (behind && o.blockNumber === undefined ? behind : real(account, o));
    const w = await world(standard, safe.address, { contractAccounts: { readController } });
    const card = await w.claim(safe.by(a!, c!));
    await safe.add(y!); // the threshold goes to 1 with it
    behind = await real(safe.address, {});
    await safe.remove(y!); // and stays 1
    expect(await w.tap(card.link)).toBe(200);
    behind = null;
    expect((await w.record()).owners?.threshold).toBe(2);
    expect(await w.stored()).toHaveLength(2);
    await safe.threshold(2n);
    expect(await w.tap(card.link)).toBe(200);
    expect(w.told).toEqual([]);
  }, 60_000);

  it("the owner who takes the list past 32 ends the pass once: the list is no longer followed", async () => {
    const many = await actors(32);
    const [extra] = await actors(1);
    const safe = await newSafe(many);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(many[0]!));
    expect(await w.stored()).toHaveLength(32);
    await safe.add(extra!);
    expect(await w.tap(card.link)).toBe(403);
    expect(w.told).toEqual(["reset"]);
  }, 120_000);
});

describe("owners met after the last claim, erc1155 holdings check", () => {
  it("met on a holdings check, with no tap by anybody", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world("erc1155", safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    await w.issuer.checkHoldings(77n, { accounts: [safe.address] });
    expect(await w.stored()).toContain(b!.address.toLowerCase());
    await safe.remove(b!);
    expect(await w.tap(card.link)).toBe(403);
    expect(w.errors).toEqual([]);
  }, 60_000);
});

// What the issuer does not find. Each is named in docs/security.md; these
// keep that page true.
describe.each(["erc721", "erc1155"] as const)("not found, %s", (standard) => {
  it("a module claims through SignMessageLib and is disabled: the links stay", async () => {
    await signLib();
    const [a, m] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await safe.enableModule(m!.address);
    // The module has the Safe approve the challenge by a delegatecall to the library; the empty signature is then good.
    const asModule: WalletPassSigner = {
      address: safe.address,
      signMessage: async ({ message }) => {
        const data = encodeFunctionData({ abi: parseAbi(["function signMessage(bytes data)"]), functionName: "signMessage", args: [hashMessage(message)] });
        await exec(m!.address, safe.address, "execTransactionFromModule", [SIGN_LIB, 0n, data, 1]);
        return "0x";
      },
    };
    expect((await w.claim(asModule)).link).toBe(card.link);
    await exec(safe.address, safe.address, "disableModule", [FIRST, m!.address]);
    expect(await w.tap(card.link)).toBe(200);
  }, 60_000);

  it("another fallback handler validates for a stranger, and the usual one is put back: the links stay", async () => {
    await yesHandler();
    const [a, eve] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await exec(safe.address, safe.address, "setFallbackHandler", [YES_HANDLER]);
    const asEve: WalletPassSigner = { address: safe.address, signMessage: ({ message }) => eve!.account.signMessage({ message }) };
    expect((await w.claim(asEve)).link).toBe(card.link);
    await exec(safe.address, safe.address, "setFallbackHandler", [SAFE_CODE.handler141.address]);
    expect(await status(w.claim(asEve))).toBe(401);
    expect(await w.tap(card.link)).toBe(200);
  }, 60_000);

  it("a Safe whose owner is a Safe: somebody leaves the inner one, and the links stay until the next claim", async () => {
    const [a, b] = await actors(2);
    const inner = await newSafe([a!, b!]);
    const outer = await newSafe([{ address: inner.address } as Actor]);
    const w = await world(standard, outer.address, owners());
    // A contract signature of the inner Safe, in the format the outer one reads (v = 0, r = the owner, s = where its signature starts).
    const by = (who: Actor): WalletPassSigner => ({
      address: outer.address,
      signMessage: async ({ message }) => {
        const encoded = concat(["0x1901", hashDomain(outer.address), structHash(hashMessage(message))]);
        const sig = await who.account.signTypedData({ domain: { chainId: chain.publicClient.chain!.id, verifyingContract: inner.address }, types: { SafeMessage: [{ name: "message", type: "bytes" }] }, primaryType: "SafeMessage", message: { message: encoded } });
        return concat([pad(inner.address), pad(toHex(65n)), "0x00", pad(toHex(65n)), sig]);
      },
    });
    const first = await w.claim(by(a!));
    await inner.remove(a!);
    expect(await w.tap(first.link)).toBe(200);
    // The outer Safe is not followed into: every repeat claim is a reset.
    const next = await w.claim(by(b!));
    expect(next.link).not.toBe(first.link);
    expect(await w.tap(first.link)).toBe(404);
    expect((await w.claim(by(b!))).link).not.toBe(next.link);
  }, 60_000);

  it("an owner is added and removed with no request in between: the links stay", async () => {
    const [a, b] = await actors(2);
    const safe = await newSafe([a!]);
    const w = await world(standard, safe.address, owners());
    const card = await w.claim(safe.by(a!));
    await safe.add(b!);
    await safe.remove(b!);
    expect(await w.tap(card.link)).toBe(200);
  }, 60_000);
});
function hashDomain(verifyingContract: Address): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "address" }], [keccak256(toHex("EIP712Domain(uint256 chainId,address verifyingContract)")), BigInt(chain.publicClient.chain!.id), verifyingContract]));
}
function structHash(message: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }], [keccak256(toHex("SafeMessage(bytes message)")), keccak256(message)]));
}
