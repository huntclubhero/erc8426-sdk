import { describe, expect, it } from "vitest";
import { concatHex, getAddress, numberToHex, serializeErc6492Signature, serializeErc8010Signature, type Address, type Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { TokenRef } from "@erc8426/core";
import { FORWARD_STATICCALL, STATICCALL_RAN_MARKER, VerifierUnavailable, publicClientSignatureVerifier, signedByOwnKey, type SignatureVerifier, type VerifyMessageClient } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof, type Harness } from "./helpers.js";

/// Review round 3 (reviewer 3): the two changes of 11:23 on 2026-12-07.
///
///  1. `signedByOwnKey`: the account's own key is looked for on the bare
///     signature and inside ONE wrapper. What it answers switches two things
///     off in the floor (`ownKey`): the second signature check, and the
///     rotation of a reclaim. So a stranger must never get a yes from it.
///  2. The verifier's second pass at the head (an ERC-6492 signature, an
///     account with no code, no block named): can it loop, what does it
///     cost, and what happens when the node cannot answer at the head it
///     just named.
///
///  Every test asserts the behaviour as fixed; where a test is marked
///  (regression) its comment says what the code did when it was written.

const FACTORY = getAddress("0x4e59b44847b379578588920ca78fbf26c0b4956c");
const DELEGATE = getAddress("0x00000000000000000000000000000000000de1e9");
const YES = `0x1626ba7e${"0".repeat(56)}` as Hex;
const MAGIC_8010 = `0x${"8010".repeat(16)}` as Hex;
const toAccount = (p: { data?: Hex }) => String(p.data).startsWith(FORWARD_STATICCALL);
/// What the forwarder hands back when the call RAN (see staticCall.ts, since
///  12:48:20 on 2026-12-07): its marker, then what the account returned.
///  The marker alone is an address with no code, or code that answered
///  nothing. An answer with no marker is a node that never ran the call.
const ran = (returned: Hex = "0x") => `${STATICCALL_RAN_MARKER}${returned.slice(2)}` as Hex;

const in6492 = (signature: Hex) => serializeErc6492Signature({ address: FACTORY, data: "0x", signature });
async function in8010(signer: PrivateKeyAccount, signature: Hex): Promise<Hex> {
  const authorization = await signer.signAuthorization({ address: DELEGATE, chainId: 1, nonce: 0 });
  return serializeErc8010Signature({ authorization, signature });
}

class HeadChain extends FakeChain {
  head = 100n;
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
  override async ownerOf(token: TokenRef): Promise<Address | null> {
    return super.ownerOf(token);
  }
}

describe("review 3: signedByOwnKey says yes only to the key's own signature of THIS message", () => {
  it("yes: bare, in an ERC-6492 wrapper, in an ERC-8010 wrapper (whoever signed its authorization), with junk between signature and suffix", async () => {
    const vera = newSigner();
    const mallory = newSigner();
    const message = "the challenge";
    const own = await vera.signMessage({ message });
    expect(await signedByOwnKey(vera.address, message, own)).toBe(true);
    expect(await signedByOwnKey(vera.address, message, in6492(own))).toBe(true);
    expect(await signedByOwnKey(vera.address, message, await in8010(vera, own))).toBe(true);
    // The wrapper is not what is trusted: the key's signature is.
    expect(await signedByOwnKey(vera.address, message, await in8010(mallory, own))).toBe(true);
  });

  it("no, and never a throw: another message, another key, another account, two wrappers, and bytes that are no signature", async () => {
    const vera = newSigner();
    const mallory = newSigner();
    const message = "the challenge";
    const own = await vera.signMessage({ message });
    const other = await vera.signMessage({ message: "another message Vera once signed" });
    const hers = await mallory.signMessage({ message });
    const cases: Record<string, Hex> = {
      "Vera's signature of another message, bare": other,
      "Vera's signature of another message in an ERC-6492 wrapper": in6492(other),
      "Vera's signature of another message in an ERC-8010 wrapper carrying an authorization Vera did sign": await in8010(vera, other),
      "Mallory's signature of this message, bare": hers,
      "Mallory's signature in an ERC-6492 wrapper": in6492(hers),
      "Mallory's signature in an ERC-8010 wrapper carrying an authorization Vera did sign": await in8010(vera, hers),
      "Vera's own signature inside two wrappers": in6492(in6492(own)),
      "Vera's own signature inside ERC-8010 inside ERC-6492": in6492(await in8010(vera, own)),
      "Vera's signature of another message followed by her right one as the 'suffix'": concatHex([other, own, numberToHex(65n, { size: 32 }), MAGIC_8010]),
      "an ERC-8010 marker and nothing else": MAGIC_8010,
      "empty": "0x",
      "odd hex": "0x123",
      "65 zero bytes": `0x${"00".repeat(65)}`,
    };
    const said: Record<string, boolean> = {};
    for (const [name, signature] of Object.entries(cases)) said[name] = await signedByOwnKey(vera.address, message, signature);
    expect(Object.keys(said)).toHaveLength(13);
    expect(Object.entries(said).filter(([, yes]) => yes)).toEqual([]);
    // And the right signature is not Mallory's account's.
    expect(await signedByOwnKey(mallory.address, message, own)).toBe(false);
    expect(await signedByOwnKey(mallory.address, message, in6492(own))).toBe(false);
    // Not a string at all.
    expect(await signedByOwnKey(vera.address, message, undefined as never)).toBe(false);
    expect(await signedByOwnKey(vera.address, message, "not hex" as never)).toBe(false);
  });
});

describe("review 3: what `ownKey` switches off in the floor, and for whom", () => {
  /// The issuer's verifier with every `verify` counted, over a client whose
  ///  every account "has code that says yes" (so a contract account's
  ///  signature verifies whatever it is: what is under test is `ownKey`).
  function setup() {
    const asked: (bigint | undefined)[] = [];
    const client: VerifyMessageClient = { verifyMessage: async () => false, call: async () => ({ data: ran(YES) }), getCode: async () => "0x6080" };
    const base = publicClientSignatureVerifier(client);
    const verifier: SignatureVerifier = {
      async verify(input) {
        asked.push(input.blockNumber);
        return base.verify(input);
      },
    };
    const chain = new HeadChain();
    const h = buildHarness({ chain, verifier, contractAccounts: { rotateOnReclaim: true } });
    return { h, chain, asked };
  }
  async function claimWith(h: Harness, account: Address, sign: (message: string) => Promise<Hex>): Promise<Response> {
    const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${account}`);
    const { message } = (await res.json()) as { message: string };
    return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await sign(message) }));
  }
  const serialOf = async (h: Harness) => (await h.issuer.stores.passes.get(TOKEN_ID))!.serial;

  it("the account's own key, bare or in either wrapper: one verification, no block, and a repeat claim rotates nothing", async () => {
    const { h, chain, asked } = setup();
    const owner = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);
    expect((await claimWith(h, owner.address, (m) => owner.signMessage({ message: m }))).status).toBe(200);
    const serial = await serialOf(h);
    for (const dress of [async (s: Hex) => s, async (s: Hex) => in6492(s), (s: Hex) => in8010(owner, s)]) {
      asked.length = 0;
      chain.head += 1n;
      expect((await claimWith(h, owner.address, async (m) => dress(await owner.signMessage({ message: m })))).status).toBe(200);
      expect(asked).toEqual([undefined]);
      expect(await serialOf(h)).toBe(serial);
    }
  });

  it("anything else is a contract account's proof: checked again at the admitted block, and a repeat claim rotates", async () => {
    const { h, chain, asked } = setup();
    const owner = newSigner();
    const stranger = newSigner();
    chain.setOwner(TOKEN_ID, owner.address);
    expect((await claimWith(h, owner.address, (m) => owner.signMessage({ message: m }))).status).toBe(200);
    let serial = await serialOf(h);
    const dressings: Record<string, (message: string) => Promise<Hex>> = {
      "another key's signature, bare": (m) => stranger.signMessage({ message: m }),
      "another key's signature in an ERC-6492 wrapper": async (m) => in6492(await stranger.signMessage({ message: m })),
      "another key's signature in an ERC-8010 wrapper whose authorization the account's key signed": async (m) => in8010(owner, await stranger.signMessage({ message: m })),
      "the account's own key's signature of ANOTHER message, in a wrapper": async () => in6492(await owner.signMessage({ message: "something else" })),
      "the account's own key's signature inside two wrappers": async (m) => in6492(in6492(await owner.signMessage({ message: m }))),
    };
    for (const [name, sign] of Object.entries(dressings)) {
      asked.length = 0;
      chain.head += 1n;
      expect((await claimWith(h, owner.address, sign)).status, name).toBe(200);
      // The first check, and the second at the block the claim was admitted at.
      expect(asked, name).toEqual([undefined, chain.head]);
      const now = await serialOf(h);
      expect(now, name).not.toBe(serial);
      serial = now;
    }
  });
});

describe("review 3: the verifier's second pass at the head (ERC-6492, an account with no code, no block named)", () => {
  /// An account with no code that the validator accepts, on a client that
  ///  can name its head. Every chain call is recorded.
  function counterfactual(options: { head?: () => Promise<bigint>; failAtBlock?: number } = {}) {
    const calls: string[] = [];
    let failures = options.failAtBlock ?? 0;
    const at = (b: bigint | undefined) => (b === undefined ? "" : `@${b}`);
    const client: VerifyMessageClient = {
      verifyMessage: async () => {
        throw new Error("viem must not be asked");
      },
      async call(p: { data?: Hex; blockNumber?: bigint }) {
        calls.push(`${toAccount(p) ? "account" : "validator"}${at(p.blockNumber)}`);
        if (p.blockNumber !== undefined && failures > 0) {
          failures--;
          throw new Error("header not found");
        }
        return toAccount(p) ? { data: ran() } : { data: "0x01" };
      },
      async getCode(p: { blockNumber?: bigint }) {
        calls.push(`code${at(p.blockNumber)}`);
        return undefined;
      },
      getBlockNumber:
        options.head ??
        (async () => {
          calls.push("head");
          return 100n;
        }),
    };
    return { client, calls };
  }
  async function wrappedProof(message: string): Promise<Hex> {
    return in6492(await newSigner().signMessage({ message }));
  }
  const ACCOUNT = getAddress("0x00000000000000000000000000000000000c0de7");

  it("does not loop: one more pass, at the block the client named", async () => {
    const { client, calls } = counterfactual();
    const message = "hello";
    expect(await publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature: await wrappedProof(message) })).toBe(true);
    expect(calls).toEqual(["account", "code", "head", "account@100", "code@100", "validator@100"]);
  });

  /// CHANGELOG: "for an account with no code yet ... its first check is six
  ///  calls where no block is named ..., and the second check three more
  ///  (four where the head is asked for again). 0.6.1 made one."
  it("a claim by such an account costs nine calls of the verifier: six for the first check, three for the second", async () => {
    const { client, calls } = counterfactual();
    const chain = new HeadChain();
    chain.head = 100n;
    const h = buildHarness({ chain, publicClient: client as never });
    chain.setOwner(TOKEN_ID, ACCOUNT);
    const res = await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${ACCOUNT}`);
    const { message } = (await res.json()) as { message: string };
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await wrappedProof(message) }))).status).toBe(200);
    expect(calls).toEqual(["account", "code", "head", "account@100", "code@100", "validator@100", "account@100", "code@100", "validator@100"]);
  });

  /// The verifier's pass at the head it has just named is the same kind of
  ///  read as the floor's second check ("a node that lacks the block it was
  ///  just asked about a moment ago usually has it on the next try"), inside
  ///  the FIRST check. As first written (11:23 on 2026-12-07) it was tried
  ///  once: 503 and a spent nonce for one "header not found". It is now
  ///  tried again.
  it("(regression) a node that cannot answer at the head the verifier just named, once: tried again, and the claim is admitted", async () => {
    const { client, calls } = counterfactual({ failAtBlock: 1 });
    const message = "hello";
    expect(await publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature: await wrappedProof(message) })).toBe(true);
    expect(calls).toEqual(["account", "code", "head", "account@100", "account@100", "code@100", "validator@100"]);

    const again = counterfactual({ failAtBlock: 1 });
    const chain = new HeadChain();
    const h = buildHarness({ chain, publicClient: again.client as never });
    chain.setOwner(TOKEN_ID, ACCOUNT);
    const challenge = (await (await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${ACCOUNT}`)).json()) as { message: string };
    const p = proof({ message: challenge.message, signature: await wrappedProof(challenge.message) });
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, p)).status).toBe(200);
  });

  it("a node that never answers at that head: unavailable (503 through the floor), after three tries of the pass", async () => {
    const { client, calls } = counterfactual({ failAtBlock: Number.POSITIVE_INFINITY });
    const message = "hello";
    await expect(publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature: await wrappedProof(message) })).rejects.toBeInstanceOf(VerifierUnavailable);
    expect(calls).toEqual(["account", "code", "head", "account@100", "account@100", "account@100"]);
  });

  /// As first written the second pass went through `this.verify`, and
  ///  `verify` taken off its object threw a TypeError for this one branch.
  it("(regression) `verify` taken off the verifier works for this account too", async () => {
    const message = "hello";
    const key = newSigner();
    const { verify } = publicClientSignatureVerifier(counterfactual().client);
    expect(await verify({ address: key.address, message, signature: await key.signMessage({ message }) })).toBe(true);
    expect(await verify({ address: ACCOUNT, message, signature: await wrappedProof(message) })).toBe(true);
  });

  /// A client whose `getBlockNumber` breaks its type and resolves to nothing
  ///  (no viem client does). As first written the second pass then named no
  ///  block and was the first pass again, for as long as the client went on
  ///  doing it (31 rounds in this test, until the stand-in named a block).
  ///  A head that is not a block number is now no answer.
  it("(regression) a `getBlockNumber` that resolves undefined: unavailable after one round (the account, its code, the head), never a repeat and never a verdict", async () => {
    let rounds = 0;
    const { client, calls } = counterfactual({ head: async () => (++rounds > 30 ? 100n : (undefined as never)) });
    const message = "hello";
    await expect(publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature: await wrappedProof(message) })).rejects.toBeInstanceOf(VerifierUnavailable);
    expect(rounds).toBe(1);
    expect(calls).toEqual(["account", "code"]);
  });

  it("(regression) the same for a head that is a number, a string or null", async () => {
    for (const notABlock of [100, "100", null]) {
      let rounds = 0;
      const { client, calls } = counterfactual({
        head: async () => {
          rounds++;
          return notABlock as never;
        },
      });
      const message = "hello";
      await expect(publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature: await wrappedProof(message) })).rejects.toBeInstanceOf(VerifierUnavailable);
      expect(rounds).toBe(1);
      expect(calls).toEqual(["account", "code"]);
    }
  });
});
