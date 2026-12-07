// Review round 2 (2026-12-07): the small items. Regression tests, tests of
// documented limits (titled DOCUMENTED LIMIT, with the sentence that
// documents each), and branches of the change that no other test runs.
import { describe, expect, it, vi } from "vitest";
import { getAddress, type Address } from "viem";
import { parseSiweMessage } from "viem/siwe";
import { parseChallenge, type TokenRef } from "@erc8426/core";
import { IssuerError, kvStores, memoryKv } from "@erc8426/issuer";

import { CONTRACT, FakeChain, TOKEN_ID, buildHarness, issuePassTo, newSigner, proof, signChallenge } from "./helpers.js";

/// A stand-in for the ERC-4361 parser, for ONE test below: with the switch
///  on it hands back a message's fields without Issued At, as a parser for
///  which that line is optional would. With the switch off it is viem's own.
const parser = vi.hoisted(() => ({ dropIssuedAt: false }));
vi.mock("viem/siwe", async (importOriginal) => {
  const original = await importOriginal<typeof import("viem/siwe")>();
  return {
    ...original,
    parseSiweMessage: (message: string) => {
      const parsed = original.parseSiweMessage(message);
      if (parser.dropIssuedAt) delete (parsed as { issuedAt?: Date }).issuedAt;
      return parsed;
    },
  };
});

describe("challenge fields: Issued At and Version", () => {
  async function presentEdited(edit: (message: string) => string) {
    const h = buildHarness();
    const owner = newSigner();
    h.chain.setOwner(TOKEN_ID, owner.address);
    const issued = await signChallenge(h, owner);
    const message = edit(issued.message);
    expect(message).not.toBe(issued.message);
    const signature = await owner.signMessage({ message });
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature }));
    return { res, message };
  }

  it("an Issued At that does not parse is refused, and so is a far future one however it is written", async () => {
    for (const value of ["tomorrow", "2999-01-01", "2999-01-01T00:00:00", "2999-01-01 00:00:00Z", "2999-01-01T00:00:00.000Z"]) {
      const { res, message } = await presentEdited((m) => m.replace(/\nIssued At: [^\n]+\n/, `\nIssued At: ${value}\n`));
      if (value !== "2999-01-01T00:00:00.000Z") expect(parseChallenge(message)).toBeNull();
      expect(res.status).toBe(400);
    }
  });

  /// Why challenge-fields.test.ts "refuses a message with no Issued At line"
  ///  and "refuses a message with no Version line" do not reach the floor's
  ///  new lines: viem's parser (2.57.1) needs both lines to read ANY field
  ///  after URI, so such a message has no chain id and no nonce and was not
  ///  a challenge before the change either. The Version check is reached
  ///  for real by a message that HAS the line with another value (the
  ///  "Version: 2" test there). The `!parsed.issuedAt` half of the Issued At
  ///  check can only be reached through a parser for which the line is
  ///  optional: the test after this one stands in for that parser.
  it("with viem's parser, a message with no Issued At line or no Version line has no chain id and no nonce", async () => {
    const h = buildHarness();
    const owner = newSigner();
    const { message } = await signChallenge(h, owner);
    for (const edited of [message.replace(/\nIssued At: [^\n]+\n/, "\n"), message.replace("\nVersion: 1\n", "\n")]) {
      expect(edited).not.toBe(message);
      const raw = parseSiweMessage(edited);
      expect(raw.chainId).toBeUndefined();
      expect(raw.nonce).toBeUndefined();
    }
  });

  it("a parsed challenge with no Issued At is refused as invalid_message by the floor's own line, before the nonce is looked at", async () => {
    const h = buildHarness();
    const owner = newSigner();
    h.chain.setOwner(TOKEN_ID, owner.address);
    const issued = await signChallenge(h, owner);
    parser.dropIssuedAt = true;
    let res: Response;
    try {
      // Everything else about the message is the issuer's own: only the missing field can refuse it.
      expect(parseChallenge(issued.message)).toMatchObject({ issuedAt: undefined, version: "1" });
      res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(issued));
    } finally {
      parser.dropIssuedAt = false;
    }
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_message");
    // The nonce was not spent: the same proof is good once the field is read again.
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(issued))).status).toBe(200);
  });
});

describe("DOCUMENTED LIMIT: BatchPassUpdate(0, max) and the persistent store", () => {
  /// CHANGELOG.md, Unreleased: "`memoryStores` has that index; `kvStores`
  ///  does not. On a store without it the issuer refuses a range wider than
  ///  `maxBatchRange` by name".
  it("on kvStores the signal every setPassBaseURI emits is refused by name and no pass is refreshed", async () => {
    const stores = kvStores(memoryKv(), { chainId: 1, contract: CONTRACT });
    expect(typeof stores.passes.tokenIds).toBe("undefined");
    const h = buildHarness({ stores });
    await issuePassTo(h, newSigner(), "1");
    h.notified.length = 0;
    const err = await h.issuer.onPassUpdate(0n, (1n << 256n) - 1n).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IssuerError);
    expect((err as IssuerError).code).toBe("invalid_request");
    expect((err as IssuerError).message).toMatch(/no tokenIds\(\) index/);
    expect(h.notified).toEqual([]);
  });
});

describe("capability.relayer: what it reads", () => {
  class ApprovalChain extends FakeChain {
    approvalReads = 0;
    async getApproved(_token: TokenRef): Promise<Address | null> {
      this.approvalReads++;
      return null;
    }
    async isApprovedForAll(_token: TokenRef, _owner: Address, _operator: Address): Promise<boolean> {
      this.approvalReads++;
      return false;
    }
  }

  /// config.ts, CapabilityConfig.relayer: "Costs two chain reads per
  ///  capability action plus one for each address listed (three for one
  ///  relayer; ERC-1155: one for each address)".
  it("a list of relayers costs two reads plus one for each address, and one relayer costs three", async () => {
    for (const count of [1, 5]) {
      const chain = new ApprovalChain();
      const relayers = Array.from({ length: count }, (_, n) => getAddress(`0x${(n + 1).toString().padStart(40, "0")}`));
      const h = buildHarness({ chain, capability: { enabled: true, relayer: count === 1 ? relayers[0]! : relayers } });
      const links = await issuePassTo({ ...h, chain }, newSigner());
      chain.approvalReads = 0;
      const before = chain.reads;
      expect((await h.post(links.feed!)).status).toBe(200);
      // The entitlement read (1, there with or without the option), then the
      // relayer's: ownerOf (counted by FakeChain.reads), getApproved, and
      // isApprovedForAll for each address.
      const relayerReads = chain.reads - before - 1 + chain.approvalReads;
      expect(relayerReads).toBe(2 + count);
    }
  });
});

/// The branches tests/e2e/relayer-authority.test.ts does not run (it covers
///  ERC-721 approved for all and approved for the token).
describe("capability.relayer: a relayer that owns the token, and the ERC-1155 binding", () => {
  const RELAYER = getAddress("0x00000000000000000000000000000000000000e1");

  it("ERC-721: a relayer that OWNS the token (it is the holder of record) is refused (409)", async () => {
    class Chain extends FakeChain {
      async getApproved(): Promise<Address | null> {
        return null;
      }
      async isApprovedForAll(): Promise<boolean> {
        return false;
      }
    }
    const chain = new Chain();
    const relayer = newSigner();
    const h = buildHarness({ chain, capability: { enabled: true, relayer: relayer.address } });
    const links = await issuePassTo({ ...h, chain }, relayer);
    const res = await h.post(links.feed!);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string; message: string }).message).toContain("owns this token");
    expect(h.executed).toHaveLength(0);
  });

  it("ERC-1155: a relayer the holder approved for all is refused (409)", async () => {
    let approved = false;
    const balances = new Map<string, bigint>();
    const chain = Object.assign(new FakeChain(), {
      balanceOf: async (token: TokenRef, account: Address) => balances.get(`${token.tokenId}:${account.toLowerCase()}`) ?? 0n,
      isApprovedForAll: async (_t: TokenRef, _owner: Address, operator: Address) => approved && operator === RELAYER,
    });
    const h = buildHarness({ standard: "erc1155", chain, capability: { enabled: true, relayer: RELAYER } });
    const holder = newSigner();
    balances.set(`77:${holder.address.toLowerCase()}`, 1n);
    const p = await signChallenge(h, holder, "77");
    expect((await h.get(`/wallet-pass/77`, proof(p))).status).toBe(200);
    const link = new URL((await h.issuer.capabilityLinksFor("77", holder.address)).feed!).pathname;
    expect((await h.post(link)).status).toBe(200);
    approved = true;
    const res = await h.post(link);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("relayer_has_authority");
    expect(h.executed).toHaveLength(1);
  });
});
