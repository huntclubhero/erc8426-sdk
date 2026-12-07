// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, createPublicClient, custom, getAddress, hashMessage, http, type Abi, type Address, type Hex, type PublicClient } from "viem";
import type { PassContext, PassFileProvider } from "@erc8426/core";
import { createWalletPassClient, WalletPassClientError, type WalletPassSigner } from "@erc8426/client";
import { createIssuer, publicClientSignatureVerifier, VerifierUnavailable, type Issuer } from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// The signature verifier: "the chain could not be asked" is not "the
///  signature is wrong".
///
///  A contract account's signature is validated by a chain call. When that
///  call gets no answer (the node is down, the request timed out, the quota
///  is spent), nothing is known about the signature. viem's `verifyMessage`
///  answers `false` in that case, and the floor used to tell the holder
///  `signature_invalid` (401), which sends them looking for a fault in their
///  wallet. It is a failed read: 503 `read_failed` with `Retry-After`.

const DAY = 86_400;

let chain: Chain;
let server: HttpServer;
let issuer: Issuer;
let petPass: { address: Address; abi: Abi };
let account: { address: Address; abi: Abi };
let deployer: Actor, inner: Actor, stranger: Actor;
let client: ReturnType<typeof createWalletPassClient>;
/// The issuer's own client: the same node, with a switch that makes every
///  `eth_call` fail in transport, as an unreachable node does.
let flaky: PublicClient;
let down = false;
let calls = 0;

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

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

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, inner, stranger] = await Promise.all([newActor(chain), newActor(chain), newActor(chain)]);
  server = await startServer();
  petPass = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  const deployed = await deploy(chain, deployer, "MockSmartAccount", [inner.address]);
  account = { ...deployed, address: getAddress(deployed.address) };
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [account.address]);

  const through = http(chain.rpcUrl)({ chain: chain.publicClient.chain!, retryCount: 0 });
  flaky = createPublicClient({
    chain: chain.publicClient.chain!,
    transport: custom(
      {
        async request(args: { method: string; params?: unknown }) {
          if (args.method === "eth_call") {
            calls++;
            // Only the signature check is cut off: the entitlement reads of
            // the same request go through, so what is under test is the
            // verifier and nothing else.
            const data = ((args.params as [{ data?: Hex; to?: Address }])[0]?.data ?? "0x") as Hex;
            const isOwnerOf = data.startsWith("0x6352211e");
            if (down && !isOwnerOf) throw new TypeError("fetch failed");
          }
          return through.request(args as never);
        },
      },
      { retryCount: 0 },
    ),
  }) as PublicClient;

  issuer = createIssuer({
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    repeat: false,
    publicClient: flaky,
    providers: [preview],
    render: ({ serial }) => ({ serial, organizationName: "Pets", description: "Pet", title: "Pet" }),
    actions: { feed: { description: "Feed", execute: async () => ({ fed: true }) } },
    onWarning: () => undefined,
  });
  server.setHandler((r) => issuer.handler(r));
  client = createWalletPassClient({ publicClient: chain.publicClient });
}, 120_000);

afterAll(async () => {
  await server?.close();
  await chain?.stop();
});

describe("a signature check the chain could not answer", () => {
  it("the verifier throws VerifierUnavailable for a contract account signature when the call gets no answer", async () => {
    const verifier = publicClientSignatureVerifier(flaky);
    const message = "hello";
    const signature = await inner.account.signMessage({ message });
    expect(await verifier.verify({ address: account.address, message, signature })).toBe(true);
    down = true;
    try {
      await expect(verifier.verify({ address: account.address, message, signature })).rejects.toBeInstanceOf(VerifierUnavailable);
    } finally {
      down = false;
    }
  });

  it("the verifier still answers false, and does not throw, when the chain answered no", async () => {
    const verifier = publicClientSignatureVerifier(flaky);
    const message = "hello";
    // Another key's signature for the account: its isValidSignature says no.
    expect(await verifier.verify({ address: account.address, message, signature: await stranger.account.signMessage({ message }) })).toBe(false);
    // Bytes that are no signature at all: the validation reverts or says no.
    expect(await verifier.verify({ address: account.address, message, signature: "0x1234" })).toBe(false);
    // A key's signature for an account with no code, by another key.
    expect(await verifier.verify({ address: inner.address, message, signature: await stranger.account.signMessage({ message }) })).toBe(false);
  });

  it("an externally owned account's own signature needs no chain call at all, so it verifies with the node down", async () => {
    const verifier = publicClientSignatureVerifier(flaky);
    const message = "hello";
    const signature = await inner.account.signMessage({ message });
    down = true;
    const before = calls;
    try {
      expect(await verifier.verify({ address: inner.address, message, signature })).toBe(true);
      expect(calls).toBe(before);
    } finally {
      down = false;
    }
  });

  it("the gated manifest answers 503 read_failed with Retry-After, not 401 signature_invalid", async () => {
    const challengeUrl = `${server.baseUrl}/wallet-pass/1/challenge?address=${account.address}`;
    const challenge = (await (await fetch(challengeUrl)).json()) as { message: string };
    const signature = await inner.account.signMessage({ message: challenge.message });
    const headers = {
      "Wallet-Pass-Proof": Buffer.from(challenge.message, "utf8").toString("base64url"),
      "Wallet-Pass-Signature": signature,
    };
    down = true;
    let res: Response;
    try {
      res = await fetch(`${server.baseUrl}/wallet-pass/1`, { headers });
    } finally {
      down = false;
    }
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    expect(res.headers.get("Retry-After")).toBeTruthy();

    // The nonce was spent by that presentation: the same proof is not good
    // again, and a fresh challenge is.
    const again = await fetch(`${server.baseUrl}/wallet-pass/1`, { headers });
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: string }).error).toBe("nonce_invalid");
    const { manifest } = await client.getManifest({ contract: petPass.address, tokenId: 1n }, { signer: accountSigner(account.address, inner) });
    expect(manifest.formats.preview).toBeTruthy();
  });

  it("a signed action answers 503 read_failed too, and runs nothing", async () => {
    down = true;
    let e: WalletPassClientError;
    try {
      e = await refusal(client.signedAction({ token: { contract: petPass.address, tokenId: 1n }, action: "feed", signer: accountSigner(account.address, inner) }));
    } finally {
      down = false;
    }
    expect(e.status).toBe(503);
    expect(e.code).toBe("read_failed");
  });

  it("a wrong signature for the contract account is still 401 signature_invalid", async () => {
    const e = await refusal(client.getManifest({ contract: petPass.address, tokenId: 1n }, { signer: accountSigner(account.address, stranger) }));
    expect(e.status).toBe(401);
    expect(e.code).toBe("signature_invalid");
  });
});

describe("EIP-7702: an account whose code is a delegation still signs with its own key", () => {
  /// Give `eoa` the code of a 7702 delegation to `target`: 0xef0100 and the
  ///  address. This is what a type 4 transaction leaves at the account.
  async function delegate(eoa: Actor, target: Address): Promise<void> {
    await chain.testClient.setCode({ address: eoa.address, bytecode: concatHex(["0xef0100", target]) });
    expect(await chain.publicClient.getCode({ address: eoa.address })).toBe(concatHex(["0xef0100", target]).toLowerCase());
  }

  it("(1) a plain externally owned account is accepted", async () => {
    const eoa = await newActor(chain);
    const verifier = publicClientSignatureVerifier(chain.publicClient);
    const message = "plain";
    expect(await verifier.verify({ address: eoa.address, message, signature: await eoa.account.signMessage({ message }) })).toBe(true);
  });

  it("(2) delegated to code with no isValidSignature: its own key's signature is accepted, another key's refused", async () => {
    const eoa = await newActor(chain);
    // PetPass has no isValidSignature and no fallback: the call reverts.
    await delegate(eoa, petPass.address);
    const verifier = publicClientSignatureVerifier(chain.publicClient);
    const message = "delegated, no 1271";
    expect(await verifier.verify({ address: eoa.address, message, signature: await eoa.account.signMessage({ message }) })).toBe(true);
    expect(await verifier.verify({ address: eoa.address, message, signature: await stranger.account.signMessage({ message }) })).toBe(false);
  });

  it("(3) delegated to code whose isValidSignature answers 0xffffffff for its key: still accepted", async () => {
    const eoa = await newActor(chain);
    // A MockSmartAccount whose signer is someone else: under the delegation
    // the account's own isValidSignature refuses the account's own key.
    const other = await deploy(chain, deployer, "MockSmartAccount", [stranger.address]);
    await delegate(eoa, other.address);
    const message = "delegated, 1271 says no";
    const signature = await eoa.account.signMessage({ message });
    const hash = hashMessage(message);
    expect(await chain.publicClient.readContract({ address: eoa.address, abi: other.abi, functionName: "isValidSignature", args: [hash, signature] })).toBe("0xffffffff");
    const verifier = publicClientSignatureVerifier(chain.publicClient);
    expect(await verifier.verify({ address: eoa.address, message, signature })).toBe(true);
  });

  it("the three hold through the issuer: each claims its pet with its own key", async () => {
    const plain = await newActor(chain);
    const noSuch = await newActor(chain);
    const saysNo = await newActor(chain);
    const other = await deploy(chain, deployer, "MockSmartAccount", [stranger.address]);
    for (const who of [plain, noSuch, saysNo]) await send(chain, deployer, petPass.address, petPass.abi, "mint", [who.address]);
    // Ids follow mint order: #1 went to the smart account above.
    await delegate(noSuch, petPass.address);
    await delegate(saysNo, other.address);
    let id = 2n;
    for (const who of [plain, noSuch, saysNo]) {
      expect((await chain.publicClient.readContract({ ...petPass, functionName: "ownerOf", args: [id] })) as Address).toBe(who.address);
      const { manifest } = await client.getManifest({ contract: petPass.address, tokenId: id }, { signer: who.account });
      expect(manifest.formats.preview).toBeTruthy();
      id++;
    }
  });
});
