import { describe, expect, it } from "vitest";
import { erc6492SignatureValidatorByteCode, serializeErc6492Signature, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FORWARD_STATICCALL, STATICCALL_RAN_MARKER, publicClientSignatureVerifier, type VerifyMessageClient } from "@erc8426/issuer";

/// The ERC-6492 exception (the wrapper's call runs, for an account with no
///  code) rests on "no code", which the verifier learns from two reads: the
///  direct question to the account, and its code. The validator call is a
///  third. With no block named, those can be answered by nodes a block
///  apart, or straddle the account's deployment, and the wrapper's call
///  would then run for an account that HAS code: the very thing the direct
///  question exists to prevent. So where the client can name its head, the
///  whole check is taken again at that one block.
const ACCOUNT = "0x00000000000000000000000000000000000000aa";
/// What the forwarder hands back when the call ran: its marker, then what
///  the account returned (nothing at all for an address with no code).
const ran = (returned = "") => `${STATICCALL_RAN_MARKER}${returned}` as Hex;
const NO = `ffffffff${"0".repeat(56)}`;

type Step = { kind: "account" | "validator" | "code" | "head"; blockNumber?: bigint };

/// A node pair: asked with no block, the account does not exist yet; asked
///  at the head (block 100), it has code that says no to this signature.
function straddling(withHead: boolean) {
  const steps: Step[] = [];
  const client: VerifyMessageClient = {
    verifyMessage: async () => {
      throw new Error("viem must not be asked");
    },
    call: async (p: { data: Hex; blockNumber?: bigint }) => {
      const validator = p.data.startsWith(erc6492SignatureValidatorByteCode);
      steps.push({ kind: validator ? "validator" : "account", ...(p.blockNumber === undefined ? {} : { blockNumber: p.blockNumber }) });
      if (validator) return { data: "0x01" as Hex }; // the wrapper's call "worked": a forged yes
      expect(p.data.startsWith(FORWARD_STATICCALL)).toBe(true);
      return p.blockNumber === undefined ? { data: ran() } : { data: ran(NO) };
    },
    getCode: async (p: { blockNumber?: bigint }) => {
      steps.push({ kind: "code", ...(p.blockNumber === undefined ? {} : { blockNumber: p.blockNumber }) });
      return p.blockNumber === undefined ? undefined : ("0x60006000" as Hex);
    },
    ...(withHead
      ? {
          getBlockNumber: async () => {
            steps.push({ kind: "head" });
            return 100n;
          },
        }
      : {}),
  };
  return { client, steps };
}

async function forgery(): Promise<{ message: string; signature: Hex }> {
  const stranger = privateKeyToAccount(generatePrivateKey());
  const message = "a challenge";
  const inner = await stranger.signMessage({ message });
  return { message, signature: serializeErc6492Signature({ address: "0x00000000000000000000000000000000000000fa", data: "0x1234", signature: inner }) };
}

describe("the ERC-6492 exception is decided in one state", () => {
  it("a client that names its head: the check is taken again at the head, the account answers for itself, and the validator never runs", async () => {
    const { client, steps } = straddling(true);
    const { message, signature } = await forgery();
    expect(await publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature })).toBe(false);
    expect(steps).toEqual([
      { kind: "account" },
      { kind: "code" },
      { kind: "head" },
      // Again, all at block 100. The account has code there and says no.
      { kind: "account", blockNumber: 100n },
    ]);
  });

  it("a block already named is used as given: the head is not asked for, and there is no second pass", async () => {
    const { client, steps } = straddling(true);
    const { message, signature } = await forgery();
    expect(await publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature, blockNumber: 100n })).toBe(false);
    expect(steps).toEqual([{ kind: "account", blockNumber: 100n }]);
  });

  it("an account with no code at the head either: one more pass at the head, then the validator, at that block", async () => {
    const steps: Step[] = [];
    const client: VerifyMessageClient = {
      verifyMessage: async () => false,
      call: async (p: { data: Hex; blockNumber?: bigint }) => {
        const validator = p.data.startsWith(erc6492SignatureValidatorByteCode);
        steps.push({ kind: validator ? "validator" : "account", ...(p.blockNumber === undefined ? {} : { blockNumber: p.blockNumber }) });
        return validator ? { data: "0x01" as Hex } : { data: ran() };
      },
      getCode: async (p: { blockNumber?: bigint }) => {
        steps.push({ kind: "code", ...(p.blockNumber === undefined ? {} : { blockNumber: p.blockNumber }) });
        return undefined;
      },
      getBlockNumber: async () => {
        steps.push({ kind: "head" });
        return 100n;
      },
    };
    const { message, signature } = await forgery();
    expect(await publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature })).toBe(true);
    expect(steps).toEqual([
      { kind: "account" },
      { kind: "code" },
      { kind: "head" },
      { kind: "account", blockNumber: 100n },
      { kind: "code", blockNumber: 100n },
      { kind: "validator", blockNumber: 100n },
    ]);
  });

  it("an answer with no marker (`null`, `0x`, or data the forwarder did not write) is a node that never ran the call: unavailable, never a verdict", async () => {
    const { message, signature } = await forgery();
    for (const data of [undefined, null, "0x", `0x1626ba7e${"0".repeat(56)}`]) {
      const client: VerifyMessageClient = {
        verifyMessage: async () => false,
        call: async () => ({ data: data as Hex | undefined }),
        getCode: async () => undefined,
        getBlockNumber: async () => 100n,
      };
      await expect(publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature })).rejects.toMatchObject({ name: "VerifierUnavailable" });
      // A bare (unwrapped) signature for a contract account: the same.
      await expect(publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature: "0x1234" })).rejects.toMatchObject({ name: "VerifierUnavailable" });
    }
  });

  it("half a byte is not a signature: an odd number of hex digits is refused with no chain call (viem would pad it and ask the account about bytes nobody sent)", async () => {
    let calls = 0;
    const client: VerifyMessageClient = {
      verifyMessage: async () => {
        calls++;
        return true;
      },
      call: async () => {
        calls++;
        return { data: ran(`1626ba7e${"0".repeat(56)}`) }; // an account that says yes to anything
      },
      getCode: async () => "0x6000" as Hex,
      getBlockNumber: async () => 100n,
    };
    const verifier = publicClientSignatureVerifier(client);
    for (const signature of ["0x1", "0x123", `0x${"ab".repeat(65)}c`] as Hex[]) {
      expect(await verifier.verify({ address: ACCOUNT, message: "m", signature })).toBe(false);
    }
    expect(calls).toBe(0);
    // Whole bytes are asked, and this account says yes.
    expect(await verifier.verify({ address: ACCOUNT, message: "m", signature: "0x1234" })).toBe(true);
    expect(calls).toBe(1);
  });

  it("DOCUMENTED LIMIT: a client that cannot name its head has no one state to ask in, and the validator runs on what two unnamed reads said", async () => {
    const { client, steps } = straddling(false);
    const { message, signature } = await forgery();
    expect(await publicClientSignatureVerifier(client).verify({ address: ACCOUNT, message, signature })).toBe(true);
    expect(steps.map((s) => s.kind)).toEqual(["account", "code", "validator"]);
    // counterfactual: false closes it for such a client too.
    expect(await publicClientSignatureVerifier(client, { counterfactual: false }).verify({ address: ACCOUNT, message, signature })).toBe(false);
  });
});

describe("an account that has code is asked directly: a wrapper's call is never made for it", () => {
  /// An account with code. It says yes to exactly one inner signature and no
  ///  to everything else. The ERC-6492 validator, if it were ever called,
  ///  would say yes (as it does once a wrapper's call has run).
  function deployed(accepts: Hex) {
    const asked: ("account" | "validator")[] = [];
    let viem = 0;
    const client: VerifyMessageClient = {
      verifyMessage: async () => {
        viem++;
        return true;
      },
      call: async (p: { data: Hex; blockNumber?: bigint }) => {
        if (p.data.startsWith(erc6492SignatureValidatorByteCode)) {
          asked.push("validator");
          return { data: "0x01" as Hex };
        }
        asked.push("account");
        expect(p.data.startsWith(FORWARD_STATICCALL)).toBe(true);
        // The account is asked about the INNER signature: the bytes it accepts appear in the call.
        return { data: ran(p.data.toLowerCase().includes(accepts.slice(2).toLowerCase()) ? `1626ba7e${"0".repeat(56)}` : NO) };
      },
      getCode: async () => "0x60006000" as Hex,
      getBlockNumber: async () => 100n,
    };
    return { client, asked, viem: () => viem };
  }
  const wrap6492 = (inner: Hex) => serializeErc6492Signature({ address: "0x00000000000000000000000000000000000000fa", data: "0x1234", signature: inner });

  it("a signature the account accepts is accepted bare and inside an ERC-6492 wrapper; the validator and viem are never asked", async () => {
    const accepted = `0x${"5a".repeat(70)}` as Hex; // not an ECDSA signature: only the account can say yes to it
    const { client, asked, viem } = deployed(accepted);
    const verifier = publicClientSignatureVerifier(client);
    expect(await verifier.verify({ address: ACCOUNT, message: "m", signature: accepted })).toBe(true);
    expect(await verifier.verify({ address: ACCOUNT, message: "m", signature: wrap6492(accepted) })).toBe(true);
    expect(asked).toEqual(["account", "account"]);
    expect(viem()).toBe(0);
  });

  it("a signature the account refuses is refused bare and inside an ERC-6492 wrapper, whatever call the wrapper carries; the validator and viem are never asked", async () => {
    const accepted = `0x${"5a".repeat(70)}` as Hex;
    const other = `0x${"6b".repeat(70)}` as Hex;
    const { client, asked, viem } = deployed(accepted);
    for (const options of [{}, { counterfactual: true }, { counterfactual: false }]) {
      const verifier = publicClientSignatureVerifier(client, options);
      expect(await verifier.verify({ address: ACCOUNT, message: "m", signature: other })).toBe(false);
      expect(await verifier.verify({ address: ACCOUNT, message: "m", signature: wrap6492(other) })).toBe(false);
    }
    expect(asked.includes("validator")).toBe(false);
    expect(viem()).toBe(0);
  });
});
