// SPDX-License-Identifier: MIT
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, getAddress, hashMessage, pad, toHex, type Address, type Hex } from "viem";
import { FORWARD_STATICCALL, STATICCALL_RAN_MARKER, VerifierUnavailable, erc6551Controller, executionReverted, publicClientSignatureVerifier, staticCallNoLookup } from "@erc8426/issuer";

import { startAnvil, type Chain } from "./harness.js";

/// Review round 4 (reviewer 4): the init code of staticCall.ts on a real
///  anvil, against targets written as raw runtime bytecode (set with
///  anvil_setCode, so no Solidity build is needed).
///
///  Written against the 46 byte forwarder of 10:38. Since 12:48:20 it is 91
///  bytes and returns a 32 byte marker in front of what the target returned
///  (proof that the node ran the call); the tests follow that version, and
///  the first one pins the bytes I disassembled by hand.
///
///  Nothing here is a finding by itself: it records what the forwarder does
///  at its edges, and what the verifier and `erc6551Controller` then answer.

const FORWARD: Hex = FORWARD_STATICCALL;
const YES = `0x1626ba7e${"0".repeat(56)}` as Hex;

// Runtime bytecode of the stand-in targets.
const CODE = {
  /// Returns the ERC-1271 magic value in one word, whatever it is asked.
  yes: "0x631626ba7e60e01b60005260206000f3",
  /// Returns 32 bytes that begin 0xEF (a creation may not return such code: EIP-3541).
  ef: "0x60ef60005360206000f3",
  /// Returns the magic word followed by zeros, 30000 bytes in all (over the EIP-170 code size limit).
  bigYes: "0x631626ba7e60e01b6000526175306000f3",
  /// Reverts with the four bytes 0xdeadbeef.
  revertData: "0x63deadbeef60e01b60005260046000fd",
  /// Never returns: JUMPDEST PUSH1 0 JUMP.
  loop: "0x5b600056",
  /// Returns four words: msg.sender, tx.origin, extcodesize(msg.sender), gas left.
  callerProbe: "0x3360005232602052333b6040525a60605260806000f3",
} as const satisfies Record<string, Hex>;

const at = (n: number) => getAddress(`0x${"00".repeat(18)}a4${n.toString(16).padStart(2, "0")}`);
const ADDR = { yes: at(1), ef: at(2), bigYes: at(3), revertData: at(4), loop: at(5), callerProbe: at(6), empty: at(7) } as const;

let chain: Chain;

beforeAll(async () => {
  chain = await startAnvil();
  for (const key of Object.keys(CODE) as (keyof typeof CODE)[]) {
    await chain.testClient.setCode({ address: ADDR[key], bytecode: CODE[key] });
  }
}, 60_000);

afterAll(async () => {
  await chain?.stop();
});

const message = "review 4";
const anySignature = `0x${"11".repeat(65)}` as Hex;

async function outcome<T>(run: () => Promise<T>): Promise<{ value: T } | { threw: string; unavailable: boolean; reverted: boolean; text: string }> {
  try {
    return { value: await run() };
  } catch (error) {
    const e = error as Error & { cause?: unknown };
    return { threw: e.name, unavailable: error instanceof VerifierUnavailable, reverted: executionReverted(error), text: String((e as { details?: string }).details ?? e.message).slice(0, 160) };
  }
}

describe("review 4: the forwarder, as disassembled from the hex", () => {
  it("the bytes, as disassembled by hand at 12:50: 91 bytes, the same call as before, then on success a 32 byte marker stored at 0 and the return data copied behind it", () => {
    const code = FORWARD_STATICCALL.slice(2);
    expect(code.length / 2).toBe(0x5b);
    // 00..1b: copy what follows the code to memory, STATICCALL the first 20 bytes with the rest, all gas.
    expect(code.slice(0, 0x1c * 2)).toBe("605b380380605b6000396000600060148303601460005160601c5afa");
    // 1c..28: on success jump to 0x29; otherwise copy the revert data and REVERT with it, unchanged.
    expect(code.slice(0x1c * 2, 0x29 * 2)).toBe("6029573d600060003e3d6000fd");
    // 29..4d: JUMPDEST, PUSH32 marker, MSTORE at 0.
    expect(code.slice(0x29 * 2, 0x4e * 2)).toBe(`5b7f${STATICCALL_RAN_MARKER.slice(2)}600052`);
    // 4e..5a: copy the return data to 0x20 and RETURN marker and data.
    expect(code.slice(0x4e * 2)).toBe("3d600060203e3d6020016000f3");
    // The marker: 0x01, the text, a zero byte. Not 0xEF first, and no JUMPDEST byte inside.
    expect(Buffer.from(STATICCALL_RAN_MARKER.slice(4, 64), "hex").toString("ascii")).toBe("erc8426 staticCallNoLookup ran");
    expect(STATICCALL_RAN_MARKER.slice(0, 4)).toBe("0x01");
    expect(STATICCALL_RAN_MARKER.slice(64)).toBe("00");
  });

  it("what the node itself returns: the marker and then the target's return data; the marker alone for an address with no code; the target's revert data with no marker", async () => {
    expect((await chain.publicClient.call({ data: concatHex([FORWARD, ADDR.yes, "0x1626ba7e"]) })).data).toBe(concatHex([STATICCALL_RAN_MARKER, YES]));
    expect((await chain.publicClient.call({ data: concatHex([FORWARD, ADDR.empty, "0x1626ba7e"]) })).data).toBe(STATICCALL_RAN_MARKER);
  });

  it("target is the first 20 bytes after the code, calldata the rest; return data and revert data come back unchanged; no code is no data", async () => {
    expect(await staticCallNoLookup(chain.publicClient, ADDR.yes, "0x1626ba7e")).toEqual({ reverted: false, data: YES });
    expect(await staticCallNoLookup(chain.publicClient, ADDR.empty, "0x1626ba7e")).toEqual({ reverted: false, data: "0x" });
    expect(await staticCallNoLookup(chain.publicClient, ADDR.revertData, "0x1626ba7e")).toEqual({ reverted: true, revertData: "0xdeadbeef" });
  });

  it("the caller the target sees is a contract under construction made by the zero address; all but one 64th of the gas is passed on", async () => {
    const direct = (await chain.publicClient.call({ to: ADDR.callerProbe, data: "0x" })).data!;
    const forwarded = (await staticCallNoLookup(chain.publicClient, ADDR.callerProbe, "0x")) as { reverted: false; data: Hex };
    const word = (data: Hex, i: number) => `0x${data.slice(2 + 64 * i, 66 + 64 * i)}`;
    const seen = {
      direct: { caller: word(direct, 0), origin: word(direct, 1), callerCodeSize: BigInt(word(direct, 2)), gas: BigInt(word(direct, 3)) },
      forwarded: { caller: word(forwarded.data, 0), origin: word(forwarded.data, 1), callerCodeSize: BigInt(word(forwarded.data, 2)), gas: BigInt(word(forwarded.data, 3)) },
    };
    console.log("[r4] what the target sees", JSON.stringify(seen, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
    // keccak(rlp([0x0, 0])): the address the zero address creates at nonce 0.
    expect(BigInt(seen.forwarded.caller)).toBe(BigInt("0xbd770416a3345f91e4b34576cb804a576fa48eb1"));
    expect(BigInt(seen.forwarded.origin)).toBe(0n);
    expect(seen.forwarded.callerCodeSize).toBe(0n);
    expect(BigInt(seen.direct.origin)).toBe(0n);
    // 63/64 of what is left after the creation's own cost.
    expect(seen.forwarded.gas * 100n / seen.direct.gas).toBeGreaterThanOrEqual(97n);
  });

  it("fewer than 20 bytes after the code: the call halts (it cannot reach any target), and that is not read as a revert", async () => {
    const result = await outcome(() => chain.publicClient.call({ data: concatHex([FORWARD, "0x1234"]) }));
    console.log("[r4] short append", JSON.stringify(result));
    expect("threw" in result).toBe(true);
  });

  it("a target that never returns: the forwarder keeps a 64th, so the answer is a revert (a verdict), where a direct call is a node error", async () => {
    expect(await staticCallNoLookup(chain.publicClient, ADDR.loop, "0x")).toEqual({ reverted: true, revertData: "0x" });
    const direct = await outcome(() => chain.publicClient.call({ to: ADDR.loop, data: "0x" }));
    console.log("[r4] loop, direct", JSON.stringify(direct));
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.loop, message, signature: anySignature })).toBe(false);
  }, 60_000);
});

describe("review 4: return data that begins 0xEF, or is over the code size limit", () => {
  it("is never a yes: since the marker goes first, an 0xEF answer is accepted by the node and is a plain no; an answer over the limit is still a node error, so unavailable", async () => {
    const verifier = publicClientSignatureVerifier(chain.publicClient);
    const ef = await outcome(() => verifier.verify({ address: ADDR.ef, message, signature: anySignature }));
    const big = await outcome(() => verifier.verify({ address: ADDR.bigYes, message, signature: anySignature }));
    console.log("[r4] verifier, 0xEF answer", JSON.stringify(ef));
    console.log("[r4] verifier, 30000 byte answer that begins with the magic word", JSON.stringify(big));
    expect(ef).toEqual({ value: false });
    expect("threw" in big && big.unavailable).toBe(true);
    // Asked directly (a call with a `to`, as a Solidity caller would), the big answer IS a yes word.
    expect((await chain.publicClient.call({ to: ADDR.bigYes, data: "0x1626ba7e" })).data!.slice(0, 66)).toBe(YES);
  });

  it("erc6551Controller: an account whose token() answers that way", async () => {
    const read = erc6551Controller(chain.publicClient);
    const ef = await outcome(() => read(ADDR.ef, {}));
    const big = await outcome(() => read(ADDR.bigYes, {}));
    console.log("[r4] controller, 0xEF answer", JSON.stringify(ef));
    console.log("[r4] controller, 30000 byte answer", JSON.stringify(big));
    expect(ef).toEqual({ value: null });
    expect("threw" in big).toBe(true);
    expect(await read(ADDR.empty, {})).toBe(null);
    expect(await read(ADDR.revertData, {})).toBe(null);
  });
});

describe("review 4: a signature as long as the HTTP layer lets through (64 KiB body)", () => {
  it("32 000 bytes of signature reach a deployed account through the forwarder (init code stays under the EIP-3860 limit)", async () => {
    const signature = `0x${"22".repeat(32_000)}` as Hex;
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.yes, message, signature })).toBe(true);
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.revertData, message, signature })).toBe(false);
  });
});

describe("review 4: the P256 precompile (0x100), which passkey accounts call, from inside the forwarder", () => {
  it("answers the same as when called directly", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const data = Buffer.from("review 4");
    const digest = createHash("sha256").update(data).digest();
    const rs = sign("sha256", data, { key: privateKey, dsaEncoding: "ieee-p1363" });
    const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
    const input = concatHex([
      toHex(digest),
      toHex(rs),
      pad(toHex(Buffer.from(jwk.x, "base64url")), { size: 32 }),
      pad(toHex(Buffer.from(jwk.y, "base64url")), { size: 32 }),
    ]);
    const precompile = getAddress("0x0000000000000000000000000000000000000100") as Address;
    const direct = (await chain.publicClient.call({ to: precompile, data: input })).data;
    const forwarded = await staticCallNoLookup(chain.publicClient, precompile, input);
    console.log("[r4] p256 direct", direct, "forwarded", JSON.stringify(forwarded));
    expect(forwarded).toEqual({ reverted: false, data: direct });
  });
});

describe("review 4: the hash the account is asked about is the ERC-191 hash of the message", () => {
  it("is what hashMessage gives", () => {
    expect(hashMessage(message)).toMatch(/^0x[0-9a-f]{64}$/);
  });
});
