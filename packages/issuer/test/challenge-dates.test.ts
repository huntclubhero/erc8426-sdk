import { describe, expect, it } from "vitest";
import { checkChallengeScope } from "@erc8426/client";
import { parseChallenge, tokenRef } from "@erc8426/core";

import { TOKEN_ID, buildHarness, newSigner, proof, signChallenge } from "./helpers.js";

/// A date line that does not parse. The ERC-4361 parser hands back an
///  Invalid Date for it, and every comparison with an Invalid Date is false,
///  so a check written as "refuse when the date is past (or ahead)" lets it
///  through. A message with a date that is not a date is not a challenge.
describe("challenge dates that do not parse", () => {
  async function presentEdited(edit: (message: string) => string) {
    const h = buildHarness();
    const owner = newSigner();
    h.chain.setOwner(TOKEN_ID, owner.address);
    const issued = await signChallenge(h, owner);
    const message = edit(issued.message);
    expect(message).not.toBe(issued.message);
    const signature = await owner.signMessage({ message });
    const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature }));
    return { h, issued, message, res, body: (await res.json()) as { error?: string } };
  }
  const line = (name: string, value: string) => (m: string) => m.replace(new RegExp(`\n${name}: [^\n]+`), `\n${name}: ${value}`);

  it("the issuer refuses an Issued At that is not a date", async () => {
    const { res, body, h, issued } = await presentEdited(line("Issued At", "banana"));
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_message");
    // Refused before the nonce is looked at: the issuer's own message is still good.
    expect((await h.get(`/wallet-pass/${TOKEN_ID}`, proof(issued))).status).toBe(200);
  });

  it("the issuer refuses an Expiration Time that is not a date", async () => {
    const { res } = await presentEdited(line("Expiration Time", "banana"));
    expect([400, 401]).toContain(res.status);
    expect(res.status).not.toBe(200);
  });

  it("the issuer refuses a Not Before that is not a date", async () => {
    const { res, body } = await presentEdited((m) => `${m.replace(/\nResources:/, "\nNot Before: banana\nResources:")}`);
    expect(res.status).toBe(400);
    expect(body.error).toBe("invalid_message");
  });

  it("parseChallenge returns null for any date line that is not a date", async () => {
    const h = buildHarness();
    const { message } = await signChallenge(h, newSigner());
    expect(parseChallenge(message)).not.toBeNull();
    expect(parseChallenge(line("Issued At", "banana")(message))).toBeNull();
    expect(parseChallenge(line("Expiration Time", "banana")(message))).toBeNull();
    expect(parseChallenge(message.replace(/\nResources:/, "\nNot Before: banana\nResources:"))).toBeNull();
  });

  it("the client refuses to sign a challenge whose Expiration Time is not a date", async () => {
    const h = buildHarness();
    const owner = newSigner();
    const { message } = await signChallenge(h, owner);
    const parsed = parseChallenge(message)!;
    const expected = { token: tokenRef(parsed.chainId, parsed.token!.contract, TOKEN_ID), action: "acquire", account: owner.address, domains: [parsed.domain], now: new Date(h.clock.now()) };
    expect(checkChallengeScope(message, expected).ok).toBe(true);
    expect(checkChallengeScope(line("Expiration Time", "banana")(message), expected).ok).toBe(false);
  });
});
