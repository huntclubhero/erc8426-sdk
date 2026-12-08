// SPDX-License-Identifier: MIT
// A Safe one of whose owners is another Safe (Safe 1.4.1 as on mainnet). Eve
// claims as an owner of the inner Safe, leaves it, and the outer Safe's own
// list of owners never changes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { concat, createWalletClient, encodeAbiParameters, encodeFunctionData, getAddress, hashDomain, hashMessage, hashStruct, http, numberToHex, pad, parseAbi, size, zeroAddress, type Abi, type Address, type Hex } from "viem";
import { proofHeaders } from "@erc8426/core";
import { contractAccountController, createIssuer, erc6551Controller, memoryStores, type ControllerReader } from "@erc8426/issuer";
import { ROOT, deploy, newActor, send, startAnvil, type Actor, type Chain } from "./harness.js";
import { SAFE_CODE as CODE } from "./safe.js";

const abi = parseAbi([
  "function setup(address[] owners,uint256 threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address paymentReceiver)",
  "function createProxyWithNonce(address singleton,bytes initializer,uint256 salt) returns (address)",
  "function removeOwner(address prev,address owner,uint256 threshold)",
  "function getOwners() view returns (address[])",
]);
const FIRST = "0x0000000000000000000000000000000000000001" as const;
let chain: Chain;
let deployer: Actor;
beforeAll(async () => {
  chain = await startAnvil();
  deployer = await newActor(chain);
  for (const c of Object.values(CODE)) await chain.testClient.setCode({ address: c.address, bytecode: c.code });
}, 120_000);
afterAll(async () => void (await chain?.stop()));

let salt = 5000n;
async function newSafe(owners: Address[]): Promise<Address> {
  const initializer = encodeFunctionData({ abi, functionName: "setup", args: [owners, 1n, zeroAddress, "0x", CODE.handler141.address, zeroAddress, 0n, zeroAddress] });
  const { result, request } = await chain.publicClient.simulateContract({ account: deployer.account, address: CODE.factory141.address, abi, functionName: "createProxyWithNonce", args: [CODE.safe141.address, initializer, ++salt] });
  await chain.publicClient.waitForTransactionReceipt({ hash: await deployer.wallet.writeContract(request as never) });
  return getAddress(result);
}
async function remove(safe: Address, owner: Address) {
  await chain.testClient.setBalance({ address: safe, value: 10n ** 20n });
  await chain.testClient.impersonateAccount({ address: safe });
  const self = createWalletClient({ account: safe, chain: chain.publicClient.chain!, transport: http(chain.rpcUrl) });
  const list = await chain.publicClient.readContract({ address: safe, abi, functionName: "getOwners" });
  const i = list.findIndex((o) => o.toLowerCase() === owner.toLowerCase());
  const receipt = await chain.publicClient.waitForTransactionReceipt({ hash: await self.writeContract({ address: safe, abi: abi as Abi, functionName: "removeOwner", args: [i === 0 ? FIRST : list[i - 1], owner, 1n] }) });
  if (receipt.status !== "success") throw new Error("removeOwner reverted");
}
const types = { SafeMessage: [{ name: "message", type: "bytes" }] } as const;
const domain = (safe: Address) => ({ chainId: chain.publicClient.chain!.id, verifyingContract: safe });
/// An owner of `safe` signs for it directly.
const direct = (safe: Address, by: Actor) => (message: string) => by.account.signTypedData({ domain: domain(safe), types, primaryType: "SafeMessage", message: { message: hashMessage(message) } });
/// An owner of `inner` signs for `outer`, of which `inner` is an owner: a contract signature (v = 0).
const through = (outer: Address, inner: Address, by: Actor) => async (message: string): Promise<Hex> => {
  const asked = concat([
    "0x1901",
    hashDomain({ domain: domain(outer) as never, types: { EIP712Domain: [{ name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "address" }] } }),
    hashStruct({ data: { message: encodeAbiParameters([{ type: "bytes32" }], [hashMessage(message)]) }, primaryType: "SafeMessage", types }),
  ]);
  const signed = await by.account.signTypedData({ domain: domain(inner), types, primaryType: "SafeMessage", message: { message: asked } });
  return concat([pad(inner), numberToHex(65, { size: 32 }), "0x00", numberToHex(size(signed), { size: 32 }), signed]);
};

it.each(["contractAccountController (0.8.0)", "erc6551Controller (as on 0.7.0)"])("%s: Eve leaves the inner Safe, another owner claims again: her links end", async (name) => {
  const [alice, bob, eve] = await Promise.all([newActor(chain), newActor(chain), newActor(chain)]);
  const inner = await newSafe([bob.address, eve.address]);
  const outer = await newSafe([alice.address, inner]);
  const collection = await deploy(chain, deployer, "PetPass", ["https://pass.example/wallet-pass/", deployer.address, 259_200n]);
  await send(chain, deployer, collection.address, collection.abi, "mint", [outer]);
  const readController: ControllerReader = name.startsWith("contract") ? contractAccountController(chain.publicClient) : erc6551Controller(chain.publicClient);
  const issuer = createIssuer({
    domain: "pass.example",
    baseUrl: "https://pass.example",
    chainId: chain.publicClient.chain!.id,
    contract: collection.address,
    mode: "gated",
    repeat: false,
    rateLimit: false as never,
    linkSecret: "zz-final-link-secret-0123456789-0123456789",
    stores: memoryStores(),
    publicClient: chain.publicClient,
    contractAccounts: { readController },
    providers: [{ format: "preview", passFile: async () => ({ body: "pass", contentType: "text/plain" }) }],
    actions: {},
    render: ({ serial }) => ({ serial, organizationName: "O", description: "D", title: "T" }),
    onError: () => {},
  });
  const claim = async (sign: (message: string) => Promise<Hex>) => {
    const { message } = await issuer.issueChallenge({ tokenId: 1n, account: outer });
    const res = await issuer.handler(new Request(issuer.passUri(1n), { headers: proofHeaders({ message, signature: await sign(message) }) }));
    return { status: res.status, url: ((await res.json()) as { formats?: { preview: string } }).formats?.preview };
  };
  const get = async (url: string) => (await issuer.handler(new Request(url))).status;

  const eves = await claim(through(outer, inner, eve));
  expect(eves.status).toBe(200);
  expect(await get(eves.url!)).toBe(200);
  await remove(inner, eve.address);
  // She can no longer claim, and the chain says so.
  expect((await claim(through(outer, inner, eve))).status).toBe(401);
  const beforeAnyClaim = await get(eves.url!);
  expect((await claim(direct(outer, alice))).status).toBe(200);
  console.error(name, { beforeAnyClaim, afterAlicesClaim: await get(eves.url!) });
  expect(await get(eves.url!)).not.toBe(200);
}, 90_000);
