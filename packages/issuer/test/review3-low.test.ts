import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, serializeErc6492Signature, type Address, type Hex } from "viem";
import type { TokenRef } from "@erc8426/core";
import { FORWARD_STATICCALL, STATICCALL_RAN_MARKER, VerifierUnavailable, publicClientSignatureVerifier, type SignatureVerifier, type VerifyMessageClient } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof, signChallenge } from "./helpers.js";

/// Review round 3 (reviewer 3): small items, at the level of the issuer
///  with a chain the test steers.
///
///  Each was first written as a test of the wrong behaviour (the worktree
///  as of 10:13 on 2026-12-07). authorize.ts, signature.ts and the CHANGELOG
///  were changed at 10:55 the same day, and where a test is marked
///  (regression) it now asserts the fixed behaviour; the others record what
///  a request costs, which the CHANGELOG now states.

const FACTORY = getAddress("0x4e59b44847b379578588920ca78fbf26c0b4956c");
const YES = `0x1626ba7e${"0".repeat(56)}` as Hex;
/// The verifier asks the ACCOUNT through a deployless forwarder (see
///  staticCall.ts) and the ERC-6492 validator through viem's deployless
///  bytecode: neither call has a `to`, so the data tells them apart.
const toAccount = (p: { data?: Hex }) => String(p.data).startsWith(FORWARD_STATICCALL);
/// What the forwarder hands back when the call RAN (see staticCall.ts, since
///  12:48:20 on 2026-12-07): its marker, then what the account returned.
///  The marker alone is an address with no code, or code that answered
///  nothing. An answer with no marker is a node that never ran the call.
const ran = (returned: Hex = "0x") => `${STATICCALL_RAN_MARKER}${returned.slice(2)}` as Hex;

/// The harness chain, with a head it can name (as `publicClientChainReader`
///  at `latest` has) and a count of every call.
class HeadChain extends FakeChain {
  head = 100n;
  heads = 0;
  /// Fail this many reads taken AT a named block, then answer.
  failAtBlock = 0;
  async blockNumber(): Promise<bigint> {
    this.heads++;
    return this.head;
  }
  override async ownerOf(token: TokenRef, blockNumber?: bigint): Promise<Address | null> {
    if (blockNumber !== undefined && this.failAtBlock > 0) {
      this.failAtBlock--;
      this.reads++;
      throw new Error("header not found");
    }
    return super.ownerOf(token);
  }
}

/// A signature the account's own key did not make: a contract account's.
async function contractAccountProof(h: ReturnType<typeof buildHarness>, account: Address, action?: string, wrap: (s: Hex) => Hex = (s) => s) {
  const q = action ? `&action=${action}` : "";
  const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${account}${q}`);
  const { message } = (await res.json()) as { message: string };
  return { message, signature: wrap(await newSigner().signMessage({ message })) };
}

describe("review 3: what the second signature check costs (CHANGELOG: one or two more calls for a deployed account, three or four for one with no code)", () => {
  /// An account with no code that the ERC-6492 validator accepts: the
  ///  ordinary counterfactual smart account. Every chain call the verifier
  ///  makes is counted.
  function counterfactualClient() {
    const calls: string[] = [];
    const client: VerifyMessageClient = {
      verifyMessage: async () => {
        throw new Error("not used");
      },
      async call(p: { data?: Hex; blockNumber?: bigint }) {
        calls.push(`${toAccount(p) ? "isValidSignature" : "validator"}${p.blockNumber === undefined ? "" : `@${p.blockNumber}`}`);
        return toAccount(p) ? { data: ran() } : { data: "0x01" };
      },
      async getCode(p: { blockNumber?: bigint }) {
        calls.push(`getCode${p.blockNumber === undefined ? "" : `@${p.blockNumber}`}`);
        return undefined;
      },
    };
    return { client, calls };
  }
  const wrap = (s: Hex) => serializeErc6492Signature({ address: FACTORY, data: "0x", signature: s });

  it("a counterfactual account's claim: six calls of the verifier where 0.6.1 made one (three, and three more for the second check)", async () => {
    const { client, calls } = counterfactualClient();
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    const account = getAddress("0x00000000000000000000000000000000000c0de1");
    chain.setOwner(TOKEN_ID, account);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, account, undefined, wrap)));
    expect(res.status).toBe(200);
    expect(calls).toEqual(["isValidSignature", "getCode", "validator", "isValidSignature@100", "getCode@100", "validator@100"]);
  });

  it("and its signed action: seven (the head is one more)", async () => {
    const { client, calls } = counterfactualClient();
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    const account = getAddress("0x00000000000000000000000000000000000c0de1");
    chain.setOwner(TOKEN_ID, account);
    const res = await h.post(`/wallet-pass/${TOKEN_ID}/actions/levelUp`, await contractAccountProof(h, account, "levelUp", wrap));
    expect(res.status).toBe(200);
    expect(calls).toEqual(["isValidSignature", "getCode", "validator", "isValidSignature@100", "getCode@100", "validator@100"]);
    expect(chain.heads).toBe(1);
  });

  it("for comparison, a deployed account: one call, and one more for the second check (the sentence holds)", async () => {
    const calls: string[] = [];
    const client: VerifyMessageClient = {
      verifyMessage: async () => false,
      async call(p: { blockNumber?: bigint }) {
        calls.push(`isValidSignature${p.blockNumber === undefined ? "" : `@${p.blockNumber}`}`);
        return { data: ran(YES) };
      },
      getCode: async () => "0x6080",
    };
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: client as never });
    const account = getAddress("0x00000000000000000000000000000000000c0de2");
    chain.setOwner(TOKEN_ID, account);
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, account)))).status).toBe(200);
    expect(calls).toEqual(["isValidSignature", "isValidSignature@100"]);
  });
});

describe("review 3: CHANGELOG 'None for an externally owned account'", () => {
  /// With the second check made for every signature (`if (!ownKey)` taken
  ///  off in memory) no other test of packages/issuer/test or of the e2e
  ///  files for contract accounts failed. This one does: the head is named
  ///  and the verifier is asked a second time.
  it("an account that signs with its own key: the signature is checked once, and a signed action names no head", async () => {
    const chain = new HeadChain();
    const asked: (bigint | undefined)[] = [];
    const verifier: SignatureVerifier = {
      async verify({ address, message, signature, blockNumber }) {
        asked.push(blockNumber);
        return isAddressEqual(await recoverMessageAddress({ message, signature }), address);
      },
    };
    const h = buildHarness({ chain, verifier });
    const owner = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);

    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await signChallenge(h, owner)))).status).toBe(200);
    expect(asked).toEqual([undefined]);

    asked.length = 0;
    chain.heads = 0;
    chain.reads = 0;
    expect((await h.post(`/wallet-pass/${TOKEN_ID}/actions/levelUp`, await signChallenge(h, owner, TOKEN_ID, "levelUp"))).status).toBe(200);
    expect(asked).toEqual([undefined]);
    expect({ reads: chain.reads, heads: chain.heads }).toEqual({ reads: 1, heads: 0 });
  });
});

describe("review 3: the second signature check is tried three times, as the admitting read is", () => {
  /// Both are reads at the block the claim is admitted at, taken after the
  ///  nonce is spent. issuer.ts (admitAtHead): "a failed claim costs the
  ///  holder a new signature, so a read the node could not answer at the
  ///  head it named is tried again before the request is given up (503)".
  it("an entitlement read the node cannot answer at the head, once: tried again, the claim is admitted", async () => {
    const chain = new HeadChain();
    const h = buildHarness({ chain });
    const owner = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);
    chain.failAtBlock = 1;
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await signChallenge(h, owner)))).status).toBe(200);
  });

  /// A verifier that cannot answer at a named block the first `failures`
  ///  times it is asked there.
  function flaky(failures: number) {
    const seen = { atBlock: 0 };
    const verifier: SignatureVerifier = {
      async verify({ blockNumber }) {
        if (blockNumber === undefined) return true;
        seen.atBlock++;
        if (seen.atBlock <= failures) throw new VerifierUnavailable();
        return true;
      },
    };
    return { verifier, seen };
  }

  it("(regression) a contract account's signature check the node cannot answer at that same head, once: tried again too, and the claim is admitted", async () => {
    const chain = new HeadChain();
    const { verifier, seen } = flaky(1);
    const h = buildHarness({ chain, verifier });
    const account = getAddress("0x00000000000000000000000000000000000c0de3");
    chain.setOwner(TOKEN_ID, account);
    // Until 10:55 on 2026-12-07 this was 503 after one try, and the holder
    // was asked for another signature.
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await contractAccountProof(h, account)))).status).toBe(200);
    expect(seen.atBlock).toBe(2);
  });

  it("three times with no answer: 503 read_failed, never a verdict, and the nonce is spent", async () => {
    const chain = new HeadChain();
    const { verifier, seen } = flaky(Number.POSITIVE_INFINITY);
    const h = buildHarness({ chain, verifier });
    const account = getAddress("0x00000000000000000000000000000000000c0de3");
    chain.setOwner(TOKEN_ID, account);
    const p = await contractAccountProof(h, account);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(p));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("read_failed");
    expect(seen.atBlock).toBe(3);
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(p))).status).toBe(401);
  });
});

describe("review 3: an account deployed between the verifier's two reads (or two nodes one block apart)", () => {
  /// The direct call finds no code (so nothing "had its say"), and `getCode`,
  ///  a moment later or from the next node, finds the account deployed.
  ///  Until 10:55 on 2026-12-07 that was `false`: 401 signature_invalid for a
  ///  valid ERC-6492 signature, where either state alone answers true. The
  ///  account is now asked once more.
  it("(regression) is asked again once code turns up, and answers for itself", async () => {
    const message = "hello";
    const signature = serializeErc6492Signature({ address: FACTORY, data: "0x", signature: await newSigner().signMessage({ message }) });
    const account = getAddress("0x00000000000000000000000000000000000c0de4");

    // The state before the deployment, alone: no code, the validator says yes.
    const before: VerifyMessageClient = {
      verifyMessage: async () => false,
      call: async (p: { data?: Hex }) => (toAccount(p) ? { data: ran() } : { data: "0x01" }),
      getCode: async () => undefined,
    };
    expect(await publicClientSignatureVerifier(before).verify({ address: account, message, signature })).toBe(true);

    // The state after it, alone: the account answers for itself.
    const after: VerifyMessageClient = { verifyMessage: async () => false, call: async () => ({ data: ran(YES) }), getCode: async () => "0x6080" };
    expect(await publicClientSignatureVerifier(after).verify({ address: account, message, signature })).toBe(true);

    // The first call answered from the first state; getCode, and every call
    // after it, from the second.
    const asked: string[] = [];
    let accountCalls = 0;
    const across: VerifyMessageClient = {
      verifyMessage: async () => false,
      async call(p: { data?: Hex }) {
        asked.push(toAccount(p) ? "isValidSignature" : "validator");
        if (!toAccount(p)) return { data: "0x01" };
        return accountCalls++ === 0 ? { data: ran() } : { data: ran(YES) };
      },
      async getCode() {
        asked.push("getCode");
        return "0x6080";
      },
    };
    expect(await publicClientSignatureVerifier(across).verify({ address: account, message, signature })).toBe(true);
    // Never the wrapper's call for an account that has code.
    expect(asked).toEqual(["isValidSignature", "getCode", "isValidSignature"]);
  });

  it("code that really answers nothing (a silent fallback) is still a plain no, wrapper or not, and the validator is never run for it", async () => {
    const message = "hello";
    const inner = await newSigner().signMessage({ message });
    const account = getAddress("0x00000000000000000000000000000000000c0de5");
    const asked: string[] = [];
    const silent: VerifyMessageClient = {
      verifyMessage: async () => false,
      async call(p: { data?: Hex }) {
        asked.push(toAccount(p) ? "isValidSignature" : "validator");
        return toAccount(p) ? { data: ran() } : { data: undefined };
      },
      getCode: async () => "0x00",
    };
    expect(await publicClientSignatureVerifier(silent).verify({ address: account, message, signature: inner })).toBe(false);
    expect(await publicClientSignatureVerifier(silent).verify({ address: account, message, signature: serializeErc6492Signature({ address: FACTORY, data: "0x", signature: inner }) })).toBe(false);
    expect(asked).not.toContain("validator");
  });
});

describe("review 3: what a rotate request costs with no option set", () => {
  /// The numbers of the route as 0.6.1 had it (no `atHead` on the rotate
  ///  proof) were taken by running these two tests with that one change made
  ///  in memory (2026-12-07): the holder's request { reads: 1, heads: 0 },
  ///  the refused one { reads: 2, heads: 0 }. So a refused request costs two
  ///  more chain calls than it did, not one: the head, and the read at the
  ///  tag that a "not entitled" at the head is compared with.
  it("the holder's rotate request: two chain calls where 0.6.1 made one (the head is new)", async () => {
    const chain = new HeadChain();
    const h = buildHarness({ chain });
    const owner = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(await signChallenge(h, owner)))).status).toBe(200);
    const p = await signChallenge(h, owner, TOKEN_ID, "rotate");
    chain.reads = 0;
    chain.heads = 0;
    expect((await h.post(`/wallet-pass/${TOKEN_ID}/rotate`, p)).status).toBe(200);
    expect({ reads: chain.reads, heads: chain.heads }).toEqual({ reads: 1, heads: 1 });
  });

  // Through 0.8.1 a third read followed: the refused account's entitlement
  // to acquire, taken before the pass record was looked up. From 0.9.0 the
  // record is looked up first, and with no pass for the token nothing more
  // is read.
  it("a refused one (403): three where 0.6.1 made two (the head, and the read at the tag that the read at the head is compared with)", async () => {
    const chain = new HeadChain();
    const h = buildHarness({ chain });
    const owner = newSigner();
    const other = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);
    const p = await signChallenge(h, other, TOKEN_ID, "rotate");
    chain.reads = 0;
    chain.heads = 0;
    expect((await h.post(`/wallet-pass/${TOKEN_ID}/rotate`, p)).status).toBe(403);
    expect({ reads: chain.reads, heads: chain.heads }).toEqual({ reads: 2, heads: 1 });
  });
});
