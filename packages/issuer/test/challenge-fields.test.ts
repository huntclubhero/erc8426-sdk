import { describe, expect, it } from "vitest";
import { parseChallenge } from "@erc8426/core";

import { TOKEN_ID, buildHarness, newSigner, proof, signChallenge } from "./helpers.js";

/// Two ERC-4361 fields the floor did not look at. Neither is what stops a
///  replay (the single-use nonce, pinned to the account, token, action and
///  expiry it was issued for, does that), so this is hygiene: a message that
///  is not the one the issuer wrote is not a challenge.
///   - `Version` MUST be `1` (ERC-4361).
///   - `Issued At` is when the message was written. The issuer writes it from
///     its own clock, so one far in the future was not written by it.
describe("challenge Version and Issued At", () => {
  async function presentEdited(edit: (message: string) => string) {
    const h = buildHarness();
    const owner = newSigner();
    h.chain.setOwner(TOKEN_ID, owner.address);
    const issued = await signChallenge(h, owner);
    const message = edit(issued.message);
    expect(message).not.toBe(issued.message);
    const signature = await owner.signMessage({ message });
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature }));
    return { h, owner, issued, res, body: (await res.json()) as { error?: string } };
  }

  it("the issuer's own challenge carries Version 1 and an Issued At of now", async () => {
    const h = buildHarness();
    const owner = newSigner();
    const { message } = await signChallenge(h, owner);
    expect(message).toContain("\nVersion: 1\n");
    const parsed = parseChallenge(message)!;
    expect(parsed.version).toBe("1");
    expect(Math.abs(parsed.issuedAt!.getTime() - h.clock.now())).toBeLessThan(1000);
  });

  it("refuses a message whose Version is not 1 as invalid_message, without spending the nonce", async () => {
    const { h, owner, issued, res, body } = await presentEdited((m) => m.replace("\nVersion: 1\n", "\nVersion: 2\n"));
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_message");
    // The nonce is still good: the message the issuer wrote verifies.
    const ok = await h.get(`/wallet-pass/${TOKEN_ID}`, proof(issued));
    expect(ok.status).toBe(200);
    void owner;
  });

  it("refuses a message with no Version line", async () => {
    const { res, body } = await presentEdited((m) => m.replace("\nVersion: 1\n", "\n"));
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_message");
  });

  const shiftIssuedAt = (ms: number) => (m: string) =>
    m.replace(/\nIssued At: ([^\n]+)\n/, (_all, at: string) => `\nIssued At: ${new Date(new Date(at).getTime() + ms).toISOString()}\n`);

  it("refuses an Issued At more than a minute in the future as invalid_message, without spending the nonce", async () => {
    const { h, issued, res, body } = await presentEdited(shiftIssuedAt(120_000));
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_message");
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(issued))).status).toBe(200);
  });

  it("allows an Issued At a little ahead (clocks of two instances differ) and one in the past", async () => {
    for (const ms of [30_000, -30_000]) {
      const { res } = await presentEdited(shiftIssuedAt(ms));
      expect(res.status).toBe(200);
    }
  });

  it("refuses a message with no Issued At line", async () => {
    const { res, body } = await presentEdited((m) => m.replace(/\nIssued At: [^\n]+\n/, "\n"));
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_message");
  });
});
