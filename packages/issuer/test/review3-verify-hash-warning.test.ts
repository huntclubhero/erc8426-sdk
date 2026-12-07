import { describe, expect, it } from "vitest";
import { eoaSignatureVerifier } from "@erc8426/issuer";

import { buildHarness } from "./helpers.js";

/// Review round 3 (reviewer 3): the warning `createIssuer` gives on a chain
///  whose viem definition verifies signatures its own way.
///
///  docs/security.md: "On such a chain create the issuer's client with
///  `ccipRead: false`; `createIssuer` warns when it was not." It should say
///  so exactly then: the chain has `verifyHash`, the issuer builds its own
///  verifier from the client, and the client's `ccipRead` is not false.

/// A stand-in for a viem PublicClient: only what `createIssuer` looks at.
function client(shape: { verifyHash?: boolean; ccipRead?: unknown }) {
  return {
    chain: { id: 1, ...(shape.verifyHash ? { verifyHash: async () => false } : {}) },
    ...("ccipRead" in shape ? { ccipRead: shape.ccipRead } : {}),
    verifyMessage: async () => false,
    call: async () => ({ data: undefined }),
    getCode: async () => undefined,
    readContract: async () => {
      throw new Error("not used: the harness passes its own chain reader");
    },
  };
}

function warningsFor(shape: Parameters<typeof client>[0], extra: Record<string, unknown> = {}): string[] {
  const heard: string[] = [];
  buildHarness({ publicClient: client(shape) as never, onWarning: (m: string) => void heard.push(m), ...extra });
  return heard.filter((m) => m.includes("verifyHash"));
}

describe("review 3: the createIssuer warning about ERC-3668 on a chain with verifyHash", () => {
  it("warns once when the chain has verifyHash and the client follows off-chain lookups (ccipRead unset, or set to anything but false)", () => {
    for (const shape of [{ verifyHash: true }, { verifyHash: true, ccipRead: undefined }, { verifyHash: true, ccipRead: {} }, { verifyHash: true, ccipRead: true }]) {
      const heard = warningsFor(shape);
      expect(heard).toHaveLength(1);
      expect(heard[0]).toContain("ccipRead: false");
    }
  });

  it("says nothing when the client was created with ccipRead: false", () => {
    expect(warningsFor({ verifyHash: true, ccipRead: false })).toEqual([]);
  });

  it("says nothing on a chain with no verifyHash, whatever ccipRead is", () => {
    expect(warningsFor({})).toEqual([]);
    expect(warningsFor({ ccipRead: {} })).toEqual([]);
  });

  it("says nothing when the issuer is given a verifier of its own (the client is then not what verifies)", () => {
    expect(warningsFor({ verifyHash: true }, { verifier: eoaSignatureVerifier() })).toEqual([]);
  });
});
