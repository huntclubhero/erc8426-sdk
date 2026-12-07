import { describe, expect, it } from "vitest";
import { concatHex, getAddress, numberToHex, serializeErc6492Signature, size, type Address, type Hex } from "viem";
import type { TokenRef } from "@erc8426/core";
import { FORWARD_STATICCALL, STATICCALL_RAN_MARKER, VerifierUnavailable, publicClientSignatureVerifier, signedByOwnKey, type VerifyMessageClient } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof } from "./helpers.js";

/// Review round 4 (reviewer 4), at the level of the issuer with a chain the
///  test steers.
///
///  History. Written against signature.ts as of 11:23:39 on 2026-12-07
///  (`signedByOwnKey`, and the head the verifier names for an account with
///  no code, reached through `this.verify`). At 11:33 three tests here
///  asserted the wrong behaviour and passed:
///   - one node that had not reached that head made an honest counterfactual
///     claim 503 with the nonce spent (the pinned check was tried once);
///   - `verify` taken off its object threw a TypeError on that one path,
///     which the floor reported as 401 signature_invalid.
///  signature.ts was changed at 11:39:59 (a plain function, three tries at
///  the head). Those tests are marked (regression) and now assert the fixed
///  behaviour. The cost tests still pass: they record what a request costs
///  (the CHANGELOG states the six since 11:42:21). The file was renamed from
///  zz-r4-verifier.test.ts at 11:47; the two describes at the end were
///  added after that, against signature.ts as of 11:46:12. Since 12:48:20 the
///  forwarder proves that it ran (a marker in front of what it returns), so
///  the stand-in clients here answer that marker for an account with no code.

const FACTORY = getAddress("0x4e59b44847b379578588920ca78fbf26c0b4956c");
const toAccount = (p: { data?: Hex }) => String(p.data).startsWith(FORWARD_STATICCALL);
/// What the forwarder answers when the call ran and the target returned nothing (no code at the address): its marker alone.
const RAN_NO_DATA = { data: STATICCALL_RAN_MARKER };
const wrap = (s: Hex) => serializeErc6492Signature({ address: FACTORY, data: "0x", signature: s });

class HeadChain extends FakeChain {
  head = 100n;
  heads = 0;
  async blockNumber(): Promise<bigint> {
    this.heads++;
    return this.head;
  }
  override async ownerOf(token: TokenRef): Promise<Address | null> {
    return super.ownerOf(token);
  }
}

async function contractAccountProof(h: ReturnType<typeof buildHarness>, account: Address, w: (s: Hex) => Hex = (s) => s) {
  const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${account}`);
  const { message } = (await res.json()) as { message: string };
  return { message, signature: w(await newSigner().signMessage({ message })) };
}

/// What viem throws for a node error that is not a revert (geth: -32000).
const nodeError = (text: string) =>
  Object.assign(new Error(text), { name: "CallExecutionError", cause: Object.assign(new Error(text), { name: "InvalidInputRpcError", code: -32000 }) });

/// The shape of a real viem PublicClient as far as the verifier looks: it
///  has `getBlockNumber`, which the stand-in of review3-low.test.ts has not.
function viemShaped(options: { validatorSays?: Hex; missAtHead?: number; validatorTimesOut?: boolean } = {}) {
  const calls: string[] = [];
  let miss = options.missAtHead ?? 0;
  const client: VerifyMessageClient = {
    verifyMessage: async () => {
      throw new Error("not used");
    },
    async call(p: { data?: Hex; blockNumber?: bigint }) {
      calls.push(`${toAccount(p) ? "isValidSignature" : "validator"}${p.blockNumber === undefined ? "" : `@${p.blockNumber}`}`);
      if (p.blockNumber === 200n && miss > 0) {
        miss -= 1;
        // What a node that has not reached the block answers.
        throw nodeError("header not found");
      }
      if (!toAccount(p) && options.validatorTimesOut) throw nodeError("execution aborted (timeout = 5s)");
      return toAccount(p) ? RAN_NO_DATA : { data: options.validatorSays ?? "0x01" };
    },
    async getCode(p: { blockNumber?: bigint }) {
      calls.push(`getCode${p.blockNumber === undefined ? "" : `@${p.blockNumber}`}`);
      return undefined;
    },
    async getBlockNumber() {
      calls.push("getBlockNumber");
      return 200n;
    },
  };
  return { client, calls };
}

const account = getAddress("0x00000000000000000000000000000000000c0de1");

describe("review 4: what the check of an account with no code costs through a real viem client (CHANGELOG: 'whose check is three calls')", () => {
  it("DOC VS CODE: an honest counterfactual claim is nine chain calls of the verifier, not six: the first check is six (two reads, the head, and the three again at it)", async () => {
    const { client, calls } = viemShaped();
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    chain.setOwner(TOKEN_ID, account);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, account, wrap)));
    expect(res.status).toBe(200);
    expect(calls).toEqual([
      "isValidSignature",
      "getCode",
      "getBlockNumber",
      "isValidSignature@200",
      "getCode@200",
      "validator@200",
      "isValidSignature@100",
      "getCode@100",
      "validator@100",
    ]);
  });

  it("a STRANGER who owns nothing: any address with no code and any wrapped bytes cost six chain calls before the 401 (0.6.1: one)", async () => {
    const { client, calls } = viemShaped({ validatorSays: "0x00" });
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    const nobody = getAddress("0x00000000000000000000000000000000000c0de3");
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, nobody, wrap)));
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toBe("signature_invalid");
    expect(calls).toEqual(["isValidSignature", "getCode", "getBlockNumber", "isValidSignature@200", "getCode@200", "validator@200"]);
  });

  it("COST, since 11:39:59: a validator call that gets no answer (here: the node's execution timeout) is made three times for that stranger, twelve chain calls in all, before the 503", async () => {
    // Whether a stranger can MAKE a real node time out through the wrapper's
    // call (which the stranger writes) is not shown here: see the report.
    const { client, calls } = viemShaped({ validatorTimesOut: true });
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    const nobody = getAddress("0x00000000000000000000000000000000000c0de3");
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, nobody, wrap)));
    expect(res.status).toBe(503);
    expect(calls.filter((c) => c === "validator@200").length).toBe(3);
    expect(calls.length).toBe(12);
  });
});

describe("review 4: the first check, taken again at a head the verifier names itself", () => {
  it("(regression) one node that has not reached that head yet: tried again, and the honest counterfactual claim is admitted", async () => {
    const { client, calls } = viemShaped({ missAtHead: 1 });
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    chain.setOwner(TOKEN_ID, account);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, account, wrap)));
    // At 11:33 this was 503 read_failed after ["isValidSignature", "getCode", "getBlockNumber", "isValidSignature@200"], with the nonce spent.
    expect(res.status).toBe(200);
    expect(calls.slice(0, 7)).toEqual(["isValidSignature", "getCode", "getBlockNumber", "isValidSignature@200", "isValidSignature@200", "getCode@200", "validator@200"]);
  });

  it("three misses at that head: 503 read_failed, never a verdict, and the nonce is spent", async () => {
    const { client } = viemShaped({ missAtHead: 3 });
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    chain.setOwner(TOKEN_ID, account);
    const presented = await contractAccountProof(h, account, wrap);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(presented));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    const again = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(presented));
    expect(again.status).toBe(401);
    expect(((await again.json()) as { error: string }).error).toBe("nonce_invalid");
  });

  it("the verifier alone: three misses are VerifierUnavailable, one is not", async () => {
    const message = "any message";
    const signature = wrap(await newSigner().signMessage({ message }));
    await expect(publicClientSignatureVerifier(viemShaped({ missAtHead: 3 }).client).verify({ address: account, message, signature })).rejects.toBeInstanceOf(VerifierUnavailable);
    expect(await publicClientSignatureVerifier(viemShaped({ missAtHead: 1 }).client).verify({ address: account, message, signature })).toBe(true);
  });
});

describe("review 4: `verify` taken off its object", () => {
  it("(regression) const { verify } = verifier works on every path, the account with no code and an ERC-6492 signature included", async () => {
    const { client } = viemShaped();
    const message = "any message";
    const signer = newSigner();
    const { verify } = publicClientSignatureVerifier(client);
    expect(await verify({ address: signer.address, message, signature: await signer.signMessage({ message }) })).toBe(true);
    // At 11:33 this one rejected with a TypeError (`this.verify`), and the floor answered 401 signature_invalid.
    expect(await verify({ address: account, message, signature: wrap(await newSigner().signMessage({ message })) })).toBe(true);

    const chain = new HeadChain();
    const h = buildHarness({ chain, verifier: { verify: (input) => verify(input) } });
    chain.setOwner(TOKEN_ID, account);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, account, wrap)));
    expect(res.status).toBe(200);
  });
});

describe("review 4: signedByOwnKey never says yes to a stranger", () => {
  const magic8010 = `0x${"8010".repeat(16)}` as Hex;
  const in8010 = (inner: Hex, suffix: Hex = `0x${"ab".repeat(96)}`, claimed: bigint = BigInt(size(suffix))) => concatHex([inner, suffix, numberToHex(claimed, { size: 32 }), magic8010]);

  it("every dressing of another key's signature, and of the holder's signature of ANOTHER message, is false; the holder's own, bare or in one wrapper, is true", async () => {
    const holder = newSigner();
    const mallory = newSigner();
    const message = "the challenge";
    const hers = await mallory.signMessage({ message });
    const his = await holder.signMessage({ message });
    const hisOfAnother = await holder.signMessage({ message: "another challenge" });

    const strangers: [string, Hex][] = [
      ["bare", hers],
      ["in ERC-6492", wrap(hers)],
      ["in ERC-8010", in8010(hers)],
      ["in two ERC-6492 wrappers", wrap(wrap(hers))],
      ["ERC-8010 inside ERC-6492", wrap(in8010(hers))],
      ["ERC-6492 inside ERC-8010", in8010(wrap(hers))],
      ["ERC-8010 whose length word cuts inside her bytes", in8010(hers, `0x${"ab".repeat(96)}`, 100n)],
      ["ERC-8010 whose length word is larger than the signature", in8010(hers, "0x", 2n ** 255n)],
      ["ERC-8010 with nothing before the suffix", in8010("0x")],
      ["the holder's signature of another message, bare", hisOfAnother],
      ["the holder's signature of another message, in ERC-6492", wrap(hisOfAnother)],
      ["the holder's signature of another message, in ERC-8010", in8010(hisOfAnother)],
      ["the holder's signature with one byte more, in ERC-6492", wrap(concatHex([his, "0x00"]))],
      ["only the two markers", concatHex([`0x${"6492".repeat(16)}`, magic8010])],
      ["empty", "0x"],
    ];
    for (const [what, signature] of strangers) expect(await signedByOwnKey(holder.address, message, signature), what).toBe(false);
    // Not a string at all (a caller of authorize that passed JSON through): false, no throw.
    expect(await signedByOwnKey(holder.address, message, { r: "0x01", s: "0x02", yParity: 0 } as never)).toBe(false);
    expect(await signedByOwnKey(holder.address, message, undefined as never)).toBe(false);

    expect(await signedByOwnKey(holder.address, message, his)).toBe(true);
    expect(await signedByOwnKey(holder.address, message, wrap(his))).toBe(true);
    expect(await signedByOwnKey(holder.address, message, in8010(his))).toBe(true);
    expect(await signedByOwnKey(holder.address, message, wrap(wrap(his)))).toBe(false);
    // The claimed address in lower case is the same account.
    expect(await signedByOwnKey(holder.address.toLowerCase() as Address, message, his)).toBe(true);
  });
});

describe("review 4: the pass at the head the verifier names cannot run more than once per try", () => {
  it("a head that is not a block number is no answer, after three chain calls, and never a loop", async () => {
    for (const head of [undefined, null, 200, "0xc8"]) {
      const calls: string[] = [];
      const client: VerifyMessageClient = {
        verifyMessage: async () => false,
        async call(p: { data?: Hex; blockNumber?: bigint }) {
          calls.push(toAccount(p) ? "isValidSignature" : "validator");
          if (calls.length > 40) throw new Error("runaway");
          return toAccount(p) ? RAN_NO_DATA : { data: "0x01" };
        },
        async getCode() {
          calls.push("getCode");
          return undefined;
        },
        async getBlockNumber() {
          calls.push("getBlockNumber");
          return head as never;
        },
      };
      const message = "any message";
      await expect(publicClientSignatureVerifier(client).verify({ address: account, message, signature: wrap(await newSigner().signMessage({ message })) })).rejects.toBeInstanceOf(VerifierUnavailable);
      expect(calls, String(head)).toEqual(["isValidSignature", "getCode", "getBlockNumber"]);
    }
  });

  it("with a real head the second pass names a block, so it cannot name a head again: one getBlockNumber for the whole check", async () => {
    const { client, calls } = viemShaped();
    const message = "any message";
    expect(await publicClientSignatureVerifier(client).verify({ address: account, message, signature: wrap(await newSigner().signMessage({ message })) })).toBe(true);
    expect(calls.filter((c) => c === "getBlockNumber").length).toBe(1);
    expect(calls.length).toBe(6);
  });
});
