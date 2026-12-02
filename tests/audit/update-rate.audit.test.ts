import { describe, expect, it } from "vitest";
import { appleFormatProvider } from "@erc8426/apple";
import { GoogleWalletApiError, googleFormatProvider, type GoogleMessage } from "@erc8426/google";
import { DEFAULT_UPDATE_INTERVAL_SECONDS, type CreateIssuerOptions, type IssuerProvider } from "@erc8426/issuer";

import { TOKEN_ID, buildHarness, issuePassTo, newSigner } from "../../packages/issuer/test/helpers.js";

/// The issuer does not push to a pass whose content is unchanged, so it
///  remembers what it pushed. These run it against the two providers this
///  SDK ships: what it remembers has to be what the platform took.

const INTERVAL_MS = DEFAULT_UPDATE_INTERVAL_SECONDS * 1000;

function rendering(shown: { state: string }): CreateIssuerOptions["render"] {
  return (ctx) => ({
    serial: ctx.serial,
    organizationName: "Example",
    description: "Pet",
    title: "Pet",
    primary: [{ key: "state", label: "STATE", value: shown.state }],
  });
}

describe("AUDIT update rate: the Apple provider", () => {
  it("a lost APNs push is not remembered as pushed: the pass's next signal sends it again", async () => {
    const pushes: string[] = [];
    let apnsDown = false;
    const apple = appleFormatProvider({
      passTypeIdentifier: "pass.example.audit",
      teamIdentifier: "TEAM123456",
      // Never read: no pass file is built here.
      certificates: {} as never,
      origin: "https://issuer.example",
      apns: {
        async pushPassUpdate(serial: string) {
          pushes.push(serial);
          if (apnsDown) throw new Error("APNs connect timed out after 5000ms");
          return [];
        },
      } as never,
    });
    const shown = { state: "a" };
    const h = buildHarness({ providers: [apple as unknown as IssuerProvider], render: rendering(shown) });
    await issuePassTo(h, newSigner());
    const signal = async () => {
      await h.issuer.onPassUpdate(TOKEN_ID);
      h.clock.advance(INTERVAL_MS);
    };
    const digest = async () => (await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest;

    await signal();
    expect(pushes).toHaveLength(1);
    expect(await digest()).toBeDefined();

    shown.state = "b";
    apnsDown = true;
    await signal();
    // No device was told about "b", and the issuer does not have it down as pushed.
    expect(pushes).toHaveLength(2);
    expect(h.errors.map(String)).toEqual(["Error: APNs connect timed out after 5000ms"]);
    expect(await digest()).toBeUndefined();

    apnsDown = false;
    await signal();
    expect(pushes).toHaveLength(3);
    expect(await digest()).toBeDefined();
    // Delivered now: the same content is not pushed a fourth time.
    await signal();
    expect(pushes).toHaveLength(3);
  });

  it("a push APNs refuses for the provider's own key is not remembered as pushed: once the key is put right the issuer sends it, with no signal", async () => {
    const reached: string[] = [];
    let keyIsWrong = false;
    const shown = { state: "a" };
    const apple = appleFormatProvider({
      passTypeIdentifier: "pass.example.audit",
      teamIdentifier: "TEAM123456",
      certificates: {} as never,
      origin: "https://issuer.example",
      apns: {
        async pushPassUpdate() {
          // What the APNs client hands back for a key APNs does not accept: nothing to send again as it stands.
          if (keyIsWrong) return [{ token: "device-1", ok: false, status: 403, reason: "InvalidProviderToken", retryable: false }];
          reached.push(shown.state);
          return [{ token: "device-1", ok: true, status: 200 }];
        },
      } as never,
    });
    const h = buildHarness({ providers: [apple as unknown as IssuerProvider], render: rendering(shown) });
    await issuePassTo(h, newSigner());
    await h.issuer.onPassUpdate(TOKEN_ID);
    h.clock.advance(INTERVAL_MS);
    shown.state = "b";
    keyIsWrong = true;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(reached).toEqual(["a"]);
    expect(h.errors.map(String)).toEqual([expect.stringMatching(/did not reach 1 of 1 device\(s\): InvalidProviderToken/)]);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    // The operator puts the key right. The state is still "b", and no signal comes: the sweep sends it.
    keyIsWrong = false;
    h.clock.advance(INTERVAL_MS);
    expect(await h.issuer.sendOwed()).toEqual({ made: 1, left: 0 });
    expect(reached).toEqual(["a", "b"]);
    // Delivered now: the same content is not pushed again.
    h.clock.advance(INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(reached).toEqual(["a", "b"]);
  });
});

describe("AUDIT update rate: the Google provider", () => {
  function google(messageFor: () => GoogleMessage | null) {
    const messages: unknown[][] = [];
    const state = { refuse: false };
    const client = {
      issuerId: "3388000000012345678",
      accessToken: async () => "t",
      request: async () => ({ status: 200, body: null, text: "" }),
      get: async () => ({}),
      insert: async () => ({}),
      patch: async () => ({}),
      upsert: async () => ({ created: false, resource: {} }),
      addMessage: async () => undefined,
      setMessages: async (_type: string, id: string, list: unknown[]) => {
        if (state.refuse) throw new GoogleWalletApiError("PATCH", id, 503, "backend error");
        messages.push(list);
      },
      saveUrl: async () => "https://pay.google.com/gp/v/save/audit",
    };
    const provider = googleFormatProvider({ client: client as never, classSuffix: "audit", origins: ["https://issuer.example"], messageFor });
    return { provider: provider as unknown as IssuerProvider, messages, state };
  }

  it("a reminder only the provider knows of is a change: it is set by the next signal, once", async () => {
    let lapsesSoon = false;
    const reminder: GoogleMessage = { header: "Last chance", body: "Your pet lapses in 2 hours.", notify: true };
    const g = google(() => (lapsesSoon ? reminder : null));
    const h = buildHarness({ providers: [g.provider], render: rendering({ state: "a" }) });
    await issuePassTo(h, newSigner());
    const signal = async () => {
      await h.issuer.onPassUpdate(TOKEN_ID);
      h.clock.advance(INTERVAL_MS);
    };
    await signal();
    await signal();
    expect(g.messages).toEqual([[]]);
    // Time passed. Nothing in the content says so.
    lapsesSoon = true;
    await signal();
    await signal();
    expect(g.messages).toEqual([[], [reminder]]);
  });

  it("a message Google did not take is not remembered as set: the next signal sets it", async () => {
    const reminder: GoogleMessage = { header: "Fed", body: "Thank you." };
    const g = google(() => reminder);
    const h = buildHarness({ providers: [g.provider], render: rendering({ state: "a" }) });
    await issuePassTo(h, newSigner());
    g.state.refuse = true;
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(g.messages).toEqual([]);
    expect(h.errors).toHaveLength(1);
    expect((await h.issuer.stores.passes.get(TOKEN_ID))!.pushedDigest).toBeUndefined();
    g.state.refuse = false;
    h.clock.advance(INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(g.messages).toEqual([[reminder]]);
    h.clock.advance(INTERVAL_MS);
    await h.issuer.onPassUpdate(TOKEN_ID);
    expect(g.messages).toEqual([[reminder]]);
  });
});
