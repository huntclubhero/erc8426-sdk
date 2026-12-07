// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, getAddress, numberToHex, type Address, type Hex } from "viem";
import { FORWARD_STATICCALL, STATICCALL_RAN_MARKER, VerifierUnavailable, erc6551Controller, executionReverted, publicClientSignatureVerifier, staticCallNoLookup } from "@erc8426/issuer";

import { startAnvil, type Chain } from "./harness.js";

/// Review round 5 (reviewer 5): the 91 byte forwarder of 12:48:20 on a real
///  anvil, tried the ways the lead listed. Targets are raw runtime bytecode
///  set with anvil_setCode. Nothing here is marked BAD: on a node that
///  reports a revert as an error (every node this suite can run) the marker
///  cannot be forged and cannot be lost.

const MARKER = STATICCALL_RAN_MARKER;
const YES = `0x1626ba7e${"0".repeat(56)}` as Hex;
const push32 = (word: Hex) => `7f${word.slice(2)}`;

const CODE = {
  /// Returns exactly the marker (32 bytes).
  returnsMarker: `0x${push32(MARKER)}60005260206000f3`,
  /// REVERTS with the marker followed by the ERC-1271 yes word.
  revertsMarkerYes: `0x${push32(MARKER)}600052${push32(YES)}60205260406000fd`,
  /// return(0, calldataload(0)): as many zero bytes as the first word of calldata says.
  sized: "0x6000356000f3",
  /// revert(0, calldataload(0)).
  sizedRevert: "0x6000356000fd",
  /// Burns gas in a loop until fewer than 0x2000 are left, then returns the yes word.
  burnThenYes: "0x5b5a61200011600c576000565b631626ba7e60e01b60005260206000f3",
  /// Returns 32 bytes that begin 0xEF.
  ef: "0x60ef60005360206000f3",
} as const satisfies Record<string, Hex>;

const at = (n: number) => getAddress(`0x${"00".repeat(18)}a5${n.toString(16).padStart(2, "0")}`);
const ADDR = { returnsMarker: at(1), revertsMarkerYes: at(2), sized: at(3), sizedRevert: at(4), burnThenYes: at(5), ef: at(6), empty: at(7) } as const;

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

const message = "review 5";
const anySignature = `0x${"11".repeat(65)}` as Hex;
const raw = (target: Address, data: Hex = "0x") => chain.publicClient.call({ data: concatHex([FORWARD_STATICCALL, target, data]) });
const size = (n: number) => numberToHex(n, { size: 32 });

describe("review 5: the success path always begins with the marker, whatever the target returns", () => {
  it("no code, 32 bytes that begin 0xEF, exactly the marker, and a target that leaves the forwarder its 64th of the gas", async () => {
    for (const [target, returned] of [
      [ADDR.empty, "0x"],
      [ADDR.ef, `0xef${"00".repeat(31)}`],
      [ADDR.returnsMarker, MARKER],
      [ADDR.burnThenYes, YES],
    ] as [Address, Hex][]) {
      const result = (await raw(target)).data;
      expect(result, target).toBe(concatHex([MARKER, returned]));
      expect(await staticCallNoLookup(chain.publicClient, target, "0x")).toEqual({ reverted: false, data: returned });
    }
  }, 60_000);

  it("a target that returns exactly the marker is an account that answered 32 bytes that are not a yes: refused, and not a token bound account", async () => {
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.returnsMarker, message, signature: anySignature })).toBe(false);
    expect(await erc6551Controller(chain.publicClient, { chainId: 31337 })(ADDR.returnsMarker, {})).toBe(null);
  });

  it("the 64th the forwarder keeps is enough for its own success path: an account that burns all the gas it is given and then says yes is accepted", async () => {
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.burnThenYes, message, signature: anySignature })).toBe(true);
  }, 60_000);
});

describe("review 5: the failure path hands on the target's revert data unchanged, marker bytes included", () => {
  it("a revert whose data is the marker followed by the yes word is a revert: never read as the success path", async () => {
    const forged = concatHex([MARKER, YES]);
    // The node reports it as an error; there is no result at all.
    await expect(raw(ADDR.revertsMarkerYes)).rejects.toThrow();
    expect(await staticCallNoLookup(chain.publicClient, ADDR.revertsMarkerYes, "0x")).toEqual({ reverted: true, revertData: forged });
    expect(await publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.revertsMarkerYes, message, signature: anySignature })).toBe(false);
    // token() reverting: not a token bound account, whatever the data says.
    expect(await erc6551Controller(chain.publicClient, { chainId: 31337 })(ADDR.revertsMarkerYes, {})).toBe(null);
  });

  it("revert data is not bounded by the code size limit: 100 000 bytes come back", async () => {
    const result = await staticCallNoLookup(chain.publicClient, ADDR.sizedRevert, size(100_000));
    expect(result.reverted).toBe(true);
    expect(((result as { revertData: Hex }).revertData.length - 2) / 2).toBe(100_000);
  }, 60_000);
});

describe("review 5: a large return (the answer is deposited as code: marker plus data may be 24 576 bytes at most)", () => {
  it("24 544 bytes come back; 24 545 are a node error, so no answer (never a revert, never a verdict)", async () => {
    const most = await staticCallNoLookup(chain.publicClient, ADDR.sized, size(24_544));
    expect(most.reverted).toBe(false);
    expect((((most as { data: Hex }).data.length - 2) / 2)).toBe(24_544);

    let thrown: unknown;
    try {
      await staticCallNoLookup(chain.publicClient, ADDR.sized, size(24_545));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeDefined();
    expect(executionReverted(thrown)).toBe(false);
    console.log("[r5] 24 545 bytes:", String((thrown as { details?: string; message?: string }).details ?? (thrown as Error).message).split("\n")[0]);
  }, 60_000);
});

describe("review 5: a block the node has not reached, and what one call could say about the block it ran at", () => {
  it("control: anvil refuses a block above its head, which the forwarder hands on as no answer", async () => {
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    await expect(staticCallNoLookup(chain.publicClient, ADDR.returnsMarker, "0x", { blockNumber: head + 5n })).rejects.toThrow();
    await expect(publicClientSignatureVerifier(chain.publicClient).verify({ address: ADDR.returnsMarker, message, signature: anySignature, blockNumber: head + 5n })).rejects.toBeInstanceOf(VerifierUnavailable);
  });

  it("OBSERVATION (docs/security.md: \"cannot be told by any single call\"): init code can return the NUMBER it ran at, and at a named block that is the block named", async () => {
    await chain.testClient.mine({ blocks: 5 });
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    // NUMBER PUSH1 0 MSTORE PUSH1 20 PUSH1 0 RETURN
    const numberAt = async (blockNumber: bigint) => BigInt((await chain.publicClient.call({ data: "0x4360005260206000f3", blockNumber })).data!);
    expect(await numberAt(head)).toBe(head);
    expect(await numberAt(head - 3n)).toBe(head - 3n);
  });
});
