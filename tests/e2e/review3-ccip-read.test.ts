// SPDX-License-Identifier: MIT
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, createPublicClient, getAddress, http, serializeErc8010Signature, type Abi, type Address, type Hex, type PublicClient, type SignedAuthorization } from "viem";
import { proofHeaders, type PassContext, type PassFileProvider } from "@erc8426/core";
import { createIssuer, erc6551Controller, publicClientSignatureVerifier, type Issuer, type VerifyMessageClient } from "@erc8426/issuer";

import { ROOT, deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// Review round 3 (reviewer 3): ERC-3668 (CCIP read) and addresses a
///  requester names.
///
///  viem's `call` follows ERC-3668 by default for a call that has a `to`:
///  when the callee reverts with `OffchainLookup(sender, urls, ...)` it
///  fetches the URLs the callee named, from the machine it runs on, and
///  calls the callee back with the answer. The verifier asks the CLAIMED
///  ACCOUNT `isValidSignature`, and the claimed account is whatever address
///  a requester puts in the challenge URL. So a stranger who owns nothing
///  deploys a contract that reverts that way, asks for a challenge for its
///  address, presents any signature, and the issuer's SERVER sends an HTTP
///  request to a URL the stranger chose (an address only the server can
///  reach, for instance); the issuer's answer (401, 403 or 503) then tells
///  the stranger what that URL returned.
///
///  History. In the worktree as of 10:13 on 2026-12-07 the verifier made
///  that call with a `to` (`client.call({ to: address, ... })`), and the
///  first describe below failed in exactly that way: the local server was
///  asked `GET /internal/admin/purge?confirm=yes&x=0xc0ffee` once per
///  presentation, and the manifest route answered 401, 403 or 503 by what it
///  returned. Through 0.6.1 nothing was fetched (viem's `verifyMessage` makes
///  one `eth_call` with no `to`). signature.ts and controller.ts were changed
///  at 10:35 to 10:38 the same day (staticCall.ts), and those tests now
///  assert the fixed behaviour.
///
///  The helper contracts' compiled bytecode is kept beside this file (see
///  `built` below).

const DAY = 86_400;
const PURGE = "GET /internal/admin/purge?confirm=yes&x=0xc0ffee";

let chain: Chain;
let server: HttpServer;
let issuer: Issuer;
let deployer: Actor, mallory: Actor;
let petPass: { address: Address; abi: Abi };
let fake: Address;
let delegate: Address;

/// Stands for a service on the issuer's own network that the outside
///  cannot reach. It records what it is asked and answers what `says` is.
let internal: Server;
let internalPort: number;
let asked: string[] = [];
let says: { status: number; body: string } = { status: 200, body: "0x00" };

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

/// The two helper contracts of packages/contracts/test/Review3OffchainAccount.sol,
///  compiled (abi and creation bytecode). Kept beside this test so it runs
///  on a fresh clone with no `forge build`. To rebuild after a change of
///  that file: `forge build` in packages/contracts, then copy `abi` and
///  `bytecode.object` of each from `out/Review3OffchainAccount.sol/`.
function built(name: string): { abi: Abi; bytecode: Hex } {
  const all = JSON.parse(readFileSync(join(ROOT, "tests", "e2e", "review3-offchain-account.built.json"), "utf8")) as Record<string, { abi: Abi; bytecode: Hex }>;
  return all[name]!;
}

/// The stranger's whole request: a challenge for the address of the
///  contract, and Mallory's own signature of it.
async function present(): Promise<{ status: number; error: string }> {
  const challenge = (await (await fetch(`${server.baseUrl}/wallet-pass/1/challenge?address=${fake}`)).json()) as { message: string };
  const signature = await mallory.account.signMessage({ message: challenge.message });
  const res = await fetch(`${server.baseUrl}/wallet-pass/1`, { headers: proofHeaders({ message: challenge.message, signature }) });
  return { status: res.status, error: ((await res.json()) as { error: string }).error };
}

/// Make `eoa`'s code a delegation to `target` with a real type 4
///  transaction (sent by a sponsor), and return the authorization.
async function delegateTo(eoa: Actor, target: Address): Promise<SignedAuthorization> {
  const authorization = await eoa.wallet.signAuthorization({ contractAddress: target });
  await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.sendTransaction({ authorizationList: [authorization], to: deployer.address }) });
  expect(await chain.publicClient.getCode({ address: eoa.address })).toBe(concatHex(["0xef0100", target]).toLowerCase());
  return authorization;
}

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, mallory] = await Promise.all([newActor(chain), newActor(chain)]);
  server = await startServer();

  internal = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.writeHead(says.status, { "Content-Type": "text/plain" });
    res.end(says.body);
  });
  internal.keepAliveTimeout = 1;
  await new Promise<void>((r) => internal.listen(0, "127.0.0.1", () => r()));
  internalPort = (internal.address() as AddressInfo).port;

  petPass = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  // Pet 1 belongs to somebody else. Mallory and her contracts own nothing.
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [deployer.address]);

  // A URL with `{data}` is fetched with GET.
  const account = built("Review3OffchainAccount");
  const url = `http://127.0.0.1:${internalPort}/internal/admin/purge?confirm=yes&x={data}`;
  fake = getAddress(
    (await chain.publicClient.waitForTransactionReceipt({ hash: await mallory.wallet.deployContract({ abi: account.abi, bytecode: account.bytecode, args: [url] }) })).contractAddress!,
  );
  const code = built("Review3OffchainDelegate");
  delegate = getAddress(
    (await chain.publicClient.waitForTransactionReceipt({ hash: await mallory.wallet.deployContract({ abi: code.abi, bytecode: code.bytecode, args: [BigInt(internalPort)] }) }))
      .contractAddress!,
  );

  // The default configuration: a viem PublicClient and no option.
  issuer = createIssuer({
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    repeat: false,
    publicClient: chain.publicClient,
    providers: [preview],
    render: ({ serial }) => ({ serial, organizationName: "Pets", description: "Pet", title: "Pet" }),
    onWarning: () => undefined,
    onError: () => undefined,
  });
  server.setHandler((r) => issuer.handler(r));
}, 120_000);

afterAll(async () => {
  await server?.close();
  await new Promise<void>((r) => {
    internal?.closeAllConnections?.();
    internal ? internal.close(() => r()) : r();
  });
  await chain?.stop();
});

describe("review 3: a claimed account that answers isValidSignature with ERC-3668 OffchainLookup", () => {
  it("the contract is what it says: asked through viem's own call, with a `to`, the URL it names IS fetched", async () => {
    asked = [];
    says = { status: 200, body: "0x00" };
    const data = "0x1626ba7e" + "00".repeat(32) + "40".padStart(64, "0") + "00".repeat(32);
    await chain.publicClient.call({ to: fake, data: data as Hex });
    expect(asked).toEqual([PURGE]);
  });

  it("what 0.6.1 called (viem's verifyMessage) fetches nothing", async () => {
    asked = [];
    const message = "any message";
    const signature = await mallory.account.signMessage({ message });
    expect(await chain.publicClient.verifyMessage({ address: fake, message, signature })).toBe(false);
    expect(asked).toEqual([]);
  });

  it("the verifier fetches nothing either, and answers a plain no", async () => {
    asked = [];
    says = { status: 200, body: "0x01" };
    const message = "any message";
    const signature = await mallory.account.signMessage({ message });
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: fake, message, signature })).toBe(false);
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: fake, message, signature, blockNumber: await chain.publicClient.getBlockNumber() })).toBe(false);
    expect(asked).toEqual([]);
  });

  it("through the issuer's manifest route: nothing is fetched, and the answer is 401 whatever the URL would have said", async () => {
    asked = [];
    for (const answer of [
      { status: 200, body: "0x00" },
      { status: 200, body: "0x01" },
      { status: 500, body: "boom" },
    ]) {
      says = answer;
      expect(await present()).toEqual({ status: 401, error: "signature_invalid" });
    }
    expect(asked).toEqual([]);
  });
});

describe("review 3: erc6551Controller asked about an account whose token() answers with OffchainLookup", () => {
  it("fetches nothing, and reads the account as having no controller", async () => {
    const holder = await newActor(chain);
    await delegateTo(holder, delegate);
    asked = [];
    says = { status: 200, body: "0x00" };
    expect(await erc6551Controller(chain.publicClient)(holder.address, {})).toBeNull();
    expect(await erc6551Controller(chain.publicClient)(holder.address, { blockNumber: await chain.publicClient.getBlockNumber() })).toBeNull();
    expect(asked).toEqual([]);
  });
});

/// An ERC-8010 signature for an account with NO code. Until 10:42 on
///  2026-12-07 it went to viem with its wrapper on when `counterfactual`
///  allowed it (the default with no `contractAccounts`). viem reads the code
///  again by itself, and when it finds the account delegated to the code the
///  authorization names it asks the account through `readContract`, with a
///  `to`. So where the verifier's own `getCode` and viem's saw two states
///  (the delegation landed between them, or the two answers came from two
///  nodes a block apart, which is how review2-contract-accounts.test.ts
///  models a node behind), the stranger's code was called the old way: the
///  last test below then recorded the GET, and the verifier answered false
///  or TRUE by what the URL returned. Such a signature is now not heard for
///  an account with no code, and that test asserts it.
describe("review 3: an ERC-8010 signature, the delegation one block ahead of the verifier's own read", () => {
  let eve: Actor;
  let authorization: SignedAuthorization;
  let lagAt = 0n;
  let lagging: VerifyMessageClient;
  beforeAll(async () => {
    eve = await newActor(chain);
    lagAt = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    authorization = await delegateTo(eve, delegate);
    const behind = <P extends { blockNumber?: bigint }>(p: P): P => (p.blockNumber === undefined ? { ...p, blockNumber: lagAt } : p);
    // As in review2-contract-accounts.test.ts: the verifier's own unnamed
    // reads are answered from the block before, viem's from the head.
    lagging = {
      verifyMessage: (p) => chain.publicClient.verifyMessage(p),
      getCode: (p) => chain.publicClient.getCode(behind(p) as never),
      call: (p) => chain.publicClient.call(behind(p) as never),
    };
  }, 60_000);

  async function wrapped(message: string): Promise<Hex> {
    return serializeErc8010Signature({ authorization, signature: await mallory.account.signMessage({ message }) });
  }

  it("with every read at the head nothing is fetched (the account has code, so it is asked without a `to`)", async () => {
    asked = [];
    says = { status: 200, body: "0x01" };
    const message = "any message";
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: eve.address, message, signature: await wrapped(message) })).toBe(false);
    expect(asked).toEqual([]);
  });

  it("with `counterfactual: false` nothing is fetched either", async () => {
    asked = [];
    const message = "any message";
    expect(await publicClientSignatureVerifier(lagging, { counterfactual: false }).verify({ address: eve.address, message, signature: await wrapped(message) })).toBe(false);
    expect(asked).toEqual([]);
  });

  it("with the default, nothing is fetched either, and the answer is a plain no whatever the URL would have said", async () => {
    const message = "any message";
    const signature = await wrapped(message);
    asked = [];
    for (const answer of [
      { status: 200, body: "0x00" },
      { status: 200, body: "0x01" },
    ]) {
      says = answer;
      expect(await publicClientSignatureVerifier(lagging).verify({ address: eve.address, message, signature })).toBe(false);
    }
    expect(asked).toEqual([]);
  });

  it("viem's own verifyMessage does fetch for this account (so the control above is not vacuous)", async () => {
    const message = "any message";
    asked = [];
    says = { status: 200, body: "0x00" };
    expect(await chain.publicClient.verifyMessage({ address: eve.address, message, signature: await wrapped(message) })).toBe(false);
    expect(asked).toEqual([PURGE]);
  });
});
