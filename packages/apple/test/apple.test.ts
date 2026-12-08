import { createHash, generateKeyPairSync } from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";

import { FEATURED_ACTION_TYPES, PKPASS_MEDIA_TYPE, isPassFileProvider, type PassContent, type PassContext, tokenRef } from "@erc8426/core";
import {
  MemoryApplePassStore,
  applePassKitWebService,
  APNS_NOT_SENT_AGAIN,
  appleFormatProvider,
  supersededContent,
  buildPkpass,
  featuredActionsFor,
  passImages,
  validateSignerCertificate,
  APNS_RETRY_AFTER_SECONDS,
  DEFAULT_APNS_RETRY,
  apnsRetryAdvice,
  createApnsClient,
  fetchImage,
  isPng,
  isPrivateAddress,
  MAX_LOG_BODY_BYTES,
  MAX_REGISTRATIONS_PER_PASS,
  MAX_PUSH_TOKENS_PER_PASS,
  SUPERSEDED_EXPIRY_BACKDATE_MS,
  SUPERSEDED_PUSH_WINDOW_MS,
  hexToRgb,
  newPassRecord,
  passEtag,
  rotatedRecord,
  toPassJson,
  type ApnsClient,
  type ApplePassStore,
  type PushOutcome,
} from "@erc8426/apple";
import { decodeProtectedHeader, importSPKI, jwtVerify } from "jose";
import forge from "node-forge";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { TINY_PNG, makeTestCerts, makeTlsIdentity, unzip, type TestCerts } from "./helpers.js";

const PASS_TYPE = "pass.example.test";
const TEAM = "TEAM123456";
const OWNER_A = "0x2B7E9A4c1F0d8e63A5b2C4D6E8F0A1b3C5d7E9F2";
const OWNER_B = "0x5F9B5a1cdED9d6B3f5E8a2C47B0e13d6A8F4c2e1";
const PUSH_TOKEN = "a".repeat(64);
const publicDns = async () => ["93.184.216.34"];

let certs: TestCerts;
beforeAll(() => {
  certs = makeTestCerts();
});

function content(overrides: Partial<PassContent> = {}): PassContent {
  return {
    serial: "s3r1al",
    style: "storeCard",
    organizationName: "Example Org",
    description: "Example pass",
    title: "EXAMPLE",
    colors: { background: "#101418", foreground: "#ffffff", label: "#abc" },
    images: { icon: { data: TINY_PNG }, logo: { data: TINY_PNG, data2x: TINY_PNG }, hero: { data: TINY_PNG } },
    header: [{ key: "no", label: "NO.", value: 412 }],
    primary: [{ key: "bal", label: "BALANCE", value: "12", changeMessage: "Balance is now %@" }],
    secondary: [{ key: "st", label: "STATUS", value: "Active" }],
    back: [{ key: "about", label: "About", value: "An example." }],
    links: [{ key: "act", label: "Do the thing", url: "https://issuer.example/a?x=1&y=2" }],
    barcode: { format: "qr", message: "https://issuer.example/t/412", altText: "412" },
    ...overrides,
  };
}

function ctx(owner: string, c: PassContent = content()): PassContext {
  return { token: tokenRef(1, OWNER_B, 412), owner: owner as `0x${string}`, content: c };
}

describe("pass.json mapping", () => {
  const opts = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };

  it("maps each style to its own top-level key", () => {
    for (const style of ["generic", "eventTicket", "storeCard", "coupon"] as const) {
      const json = toPassJson(content({ style }), opts);
      expect(json[style]).toBeDefined();
      for (const other of ["generic", "eventTicket", "storeCard", "coupon"].filter((s) => s !== style)) {
        expect(json[other]).toBeUndefined();
      }
    }
  });

  it("maps identity, colors, barcode, fields and links", () => {
    const json = toPassJson(content(), opts) as Record<string, any>;
    expect(json).toMatchObject({
      formatVersion: 1,
      passTypeIdentifier: PASS_TYPE,
      teamIdentifier: TEAM,
      serialNumber: "s3r1al",
      organizationName: "Example Org",
      description: "Example pass",
      logoText: "EXAMPLE",
      sharingProhibited: true,
      backgroundColor: "rgb(16,20,24)",
      foregroundColor: "rgb(255,255,255)",
      labelColor: "rgb(170,187,204)",
    });
    expect(json.barcodes).toEqual([
      { format: "PKBarcodeFormatQR", message: "https://issuer.example/t/412", messageEncoding: "iso-8859-1", altText: "412" },
    ]);
    expect(json.webServiceURL).toBeUndefined();
    const card = json.storeCard;
    expect(card.primaryFields[0]).toEqual({ key: "bal", label: "BALANCE", value: "12", changeMessage: "Balance is now %@" });
    expect(card.headerFields[0]).toEqual({ key: "no", label: "NO.", value: 412 });
    // Links lead the back and are anchors. `&` is written as it is: Wallet
    // does not decode `&amp;`, so escaped, every parameter after the first
    // was lost (seen on a phone, 2026-12).
    expect(card.backFields[0]).toEqual({
      key: "act",
      label: "Do the thing",
      value: "Do the thing",
      attributedValue: '<a href="https://issuer.example/a?x=1&y=2">Do the thing</a>',
    });
    expect(card.backFields[1]).toEqual({ key: "about", label: "About", value: "An example." });
  });

  it("a link's address and text cannot end the anchor, and `&` in a label stays `&`", () => {
    const json = toPassJson(
      {
        serial: "s",
        organizationName: "O",
        description: "D",
        title: "T",
        links: [{ key: "k", label: 'Fish & chips <b> "now"', url: 'https://issuer.example/a?q="x"&r=<y>&s=1' }],
      },
      { passTypeIdentifier: "pass.example", teamIdentifier: "TEAM" },
    ) as Record<string, { backFields: Array<{ attributedValue?: string }> }>;
    const kind = Object.keys(json).find((k) => json[k]?.backFields)!;
    expect(json[kind]!.backFields[0]!.attributedValue).toBe('<a href="https://issuer.example/a?q=%22x%22&r=%3Cy%3E&s=1">Fish & chips &lt;b&gt; "now"</a>');
    // What the phone opens is the address that was given.
    expect(new URL("https://issuer.example/a?q=%22x%22&r=%3Cy%3E&s=1").searchParams.get("s")).toBe("1");
  });

  it("maps expiry, voided, relevance and locations", () => {
    const json = toPassJson(
      content({
        expiresAt: new Date("2030-01-02T03:04:05.678Z"),
        voided: true,
        relevantDate: new Date("2029-01-01T00:00:00Z"),
        locations: Array.from({ length: 12 }, (_, i) => ({ latitude: i, longitude: -i, relevantText: "near" })),
      }),
      opts,
    ) as Record<string, any>;
    expect(json.expirationDate).toBe("2030-01-02T03:04:05Z");
    expect(json.voided).toBe(true);
    expect(json.relevantDate).toBe("2029-01-01T00:00:00Z");
    expect(json.locations).toHaveLength(10);
    expect(json.locations[0]).toEqual({ latitude: 0, longitude: -0, relevantText: "near" });
  });

  it("fills an event ticket from the event block", () => {
    const startsAt = new Date("2031-05-06T19:30:00Z");
    const json = toPassJson(
      content({ style: "eventTicket", primary: [], secondary: [], event: { name: "The Show", venue: "Hall", startsAt } }),
      opts,
    ) as Record<string, any>;
    expect(json.eventTicket.primaryFields[0]).toMatchObject({ key: "event", value: "The Show" });
    expect(json.eventTicket.secondaryFields[0]).toMatchObject({ key: "venue", value: "Hall" });
    expect(json.eventTicket.auxiliaryFields[0]).toMatchObject({ key: "starts", value: "2031-05-06T19:30:00Z", dateStyle: "PKDateStyleMedium" });
    expect(json.relevantDate).toBe("2031-05-06T19:30:00Z");
  });

  it("requires a long enough token alongside webServiceURL", () => {
    expect(() => toPassJson(content(), { ...opts, webServiceURL: "https://issuer.example/apple" })).toThrow(/authenticationToken/);
    const json = toPassJson(content(), { ...opts, webServiceURL: "https://issuer.example/apple", authenticationToken: "t".repeat(32) });
    expect(json.webServiceURL).toBe("https://issuer.example/apple");
  });

  it("refuses duplicate keys, which Apple would drop silently", () => {
    expect(() => toPassJson(content({ links: [{ key: "about", label: "x", url: "https://issuer.example/x" }] }), opts)).toThrow(/duplicate/);
  });

  it("converts short and long hex", () => {
    expect(hexToRgb("#fff")).toBe("rgb(255,255,255)");
    expect(hexToRgb("0E2A3A")).toBe("rgb(14,42,58)");
    expect(() => hexToRgb("blue")).toThrow();
  });
});

describe("legacy face field caps", () => {
  const opts = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
  const f = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => ({ key: `${prefix}${i}`, label: prefix.toUpperCase(), value: String(i) }));

  it("refuses more than four secondary and auxiliary fields combined on generic and storeCard, and more than one primary", () => {
    for (const style of ["generic", "storeCard"] as const) {
      expect(() => toPassJson(content({ style, secondary: f(3, "s"), auxiliary: f(2, "a") }), opts)).toThrow(/at most 4 secondary and auxiliary fields combined; 3 secondary and 2 auxiliary/);
      expect(() => toPassJson(content({ style, secondary: f(5, "s"), auxiliary: [] }), opts)).toThrow(/at most 4/);
      expect(() => toPassJson(content({ style, secondary: f(2, "s"), auxiliary: f(2, "a") }), opts)).not.toThrow();
      expect(() => toPassJson(content({ style, secondary: f(4, "s"), auxiliary: [] }), opts)).not.toThrow();
      expect(() => toPassJson(content({ style, primary: f(2, "p") }), opts)).toThrow(/shows 1 primary field; 2 given/);
    }
    // A posterGeneric pass ships the poster's fields into its legacy dictionary as Apple's sample does; the poster face keeps its own limits.
    expect(() => toPassJson(content({ style: "posterGeneric", secondary: f(3, "s"), auxiliary: f(2, "a") }), opts)).not.toThrow();
    // eventTicket and coupon are not capped by this rule.
    for (const style of ["eventTicket", "coupon"] as const) {
      expect(() => toPassJson(content({ style, secondary: f(3, "s"), auxiliary: f(2, "a") }), opts)).not.toThrow();
    }
  });

  it("refuses more than three header fields on every style", () => {
    for (const style of ["generic", "storeCard", "eventTicket", "coupon"] as const) {
      expect(() => toPassJson(content({ style, header: f(4, "h") }), opts)).toThrow(/up to 3 header fields; 4 given/);
      expect(() => toPassJson(content({ style, header: f(3, "h") }), opts)).not.toThrow();
    }
  });
});

describe("featured actions (iOS 27)", () => {
  const opts = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
  const json = (c: PassContent) => toPassJson(c, opts) as Record<string, any>;

  it("is absent unless the content carries featured actions", () => {
    expect(json(content())).not.toHaveProperty("featuredActions");
    expect(json(content({ featuredActions: [] }))).not.toHaveProperty("featuredActions");
    expect(featuredActionsFor(content())).toBeUndefined();
  });

  it("emits Apple's array shape, in order, for fixed URLs and for link references", () => {
    const c = content({
      featuredActions: [
        { id: "offers", type: "membershipBenefits", url: "https://issuer.example/offers" },
        { id: "feed", type: "addToBalance", link: "act" },
      ],
    });
    expect(json(c).featuredActions).toEqual([
      { identifier: "offers", type: "membershipBenefits", url: "https://issuer.example/offers" },
      { identifier: "feed", type: "addToBalance", url: "https://issuer.example/a?x=1&y=2" },
    ]);
    // The type list is closed: an unknown type would fail at signing with an opaque "type is missing", so it is refused here by name.
    expect(() => json(content({ featuredActions: [{ id: "x", type: "somethingNew" as "shop", url: "https://issuer.example/x" }] }))).toThrow(
      /type "somethingNew", which Apple Wallet does not define/,
    );
    expect(() => json(content({ featuredActions: [{ id: "x", type: "website" as "shop", url: "https://issuer.example/x" }] }))).toThrow(/membershipBenefits, viewOffersRewards/);
    for (const type of FEATURED_ACTION_TYPES.filter((t) => t !== "place")) {
      expect(json(content({ featuredActions: [{ id: "t", type, url: "https://issuer.example/t" }] })).featuredActions[0].type).toBe(type);
    }
    // Works on every style, poster included.
    for (const style of ["generic", "eventTicket", "coupon", "posterGeneric"] as const) {
      expect(json(content({ style, secondary: [], auxiliary: [], featuredActions: [{ id: "o", type: "shop", url: "https://issuer.example/shop" }] })).featuredActions).toHaveLength(1);
    }
  });

  it("a place action carries a placeIdentifier and no URL, and signs", async () => {
    const place = content({ featuredActions: [{ id: "venue", type: "place", placeIdentifier: "I63802885C8189B2B" }] });
    expect(json(place).featuredActions).toEqual([{ identifier: "venue", type: "place", placeIdentifier: "I63802885C8189B2B" }]);
    expect(() => json(content({ featuredActions: [{ id: "venue", type: "place", url: "https://maps.apple.com/?q=x" } as never] }))).toThrow(/takes a placeIdentifier, not a url or link/);
    expect(() => json(content({ featuredActions: [{ id: "venue", type: "place", link: "act" } as never] }))).toThrow(/takes a placeIdentifier/);
    expect(() => json(content({ featuredActions: [{ id: "venue", type: "place", placeIdentifier: "" } as never] }))).toThrow(/needs a placeIdentifier/);
    expect(() => json(content({ featuredActions: [{ id: "s", type: "shop", url: "https://issuer.example/s", placeIdentifier: "I1" } as never] }))).toThrow(/not a placeIdentifier/);
    // The signing library accepts both the place form and a URL form.
    const certs = makeTestCerts();
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs };
    const signed = JSON.parse(unzip(await buildPkpass(place, base))["pass.json"]!.toString()) as Record<string, any>;
    expect(signed.featuredActions).toEqual([{ identifier: "venue", type: "place", placeIdentifier: "I63802885C8189B2B" }]);
    const shop = content({ featuredActions: [{ id: "s", type: "membershipBenefits", url: "https://issuer.example/offers" }] });
    const signedShop = JSON.parse(unzip(await buildPkpass(shop, base))["pass.json"]!.toString()) as Record<string, any>;
    expect(signedShop.featuredActions[0]).toEqual({ identifier: "s", type: "membershipBenefits", url: "https://issuer.example/offers" });
  });

  it("refuses more than two, duplicate ids, missing types and unknown link references", () => {
    const three = [1, 2, 3].map((n) => ({ id: `a${n}`, type: "shop" as const, url: `https://issuer.example/${n}` }));
    expect(() => json(content({ featuredActions: three }))).toThrow(/at most 2 featured actions; 3 given/);
    expect(() =>
      json(content({ featuredActions: [{ id: "a", type: "shop", url: "https://issuer.example/1" }, { id: "a", type: "shop", url: "https://issuer.example/2" }] })),
    ).toThrow(/duplicate featured action id "a"/);
    expect(() => json(content({ featuredActions: [{ id: "a", type: "" as "shop", url: "https://issuer.example/1" }] }))).toThrow(/does not define/);
    expect(() => json(content({ featuredActions: [{ id: "a", type: "shop", link: "nope" }] }))).toThrow(/references link "nope"/);
  });

  it("requires an absolute https URL", () => {
    for (const url of ["www.example.com/offers", "http://issuer.example/offers", "javascript:alert(1)", "/offers", "", "mailto:a@b.c"]) {
      expect(() => json(content({ featuredActions: [{ id: "a", type: "shop", url }] })), url).toThrow(/https/);
    }
    // A link reference is checked the same way.
    expect(() => json(content({ links: [{ key: "act", label: "x", url: "http://issuer.example/a" }], featuredActions: [{ id: "a", type: "shop", link: "act" }] }))).toThrow(/https/);
  });

  it("a link reference is resolved at render time, so it follows the capability URL after rotation", async () => {
    const before = content({ links: [{ key: "feed", label: "Feed", url: "https://issuer.example/wallet-pass/links/AAAA" }], featuredActions: [{ id: "feed", type: "addToBalance", link: "feed" }] });
    const after = content({ links: [{ key: "feed", label: "Feed", url: "https://issuer.example/wallet-pass/links/BBBB" }], featuredActions: [{ id: "feed", type: "addToBalance", link: "feed" }] });
    expect(json(before).featuredActions[0].url).toBe("https://issuer.example/wallet-pass/links/AAAA");
    expect(json(after).featuredActions[0].url).toBe("https://issuer.example/wallet-pass/links/BBBB");
    // Through the signed bundle too.
    const certs = makeTestCerts();
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs };
    const read = async (c: PassContent) => JSON.parse(unzip(await buildPkpass(c, base))["pass.json"]!.toString()) as Record<string, any>;
    expect((await read(before)).featuredActions[0].url).toContain("/AAAA");
    expect((await read(after)).featuredActions[0].url).toContain("/BBBB");
  });

  it("a superseded pass carries no featured action that points at a capability link", () => {
    const live = content({
      featuredActions: [
        { id: "offers", type: "membershipBenefits", url: "https://issuer.example/offers" },
        { id: "feed", type: "addToBalance", link: "act" },
      ],
    });
    // Voided content keeps only the fixed URL action; the link reference is dropped without error even when the links are gone.
    const voided = json({ ...live, voided: true, links: [] });
    expect(voided.voided).toBe(true);
    expect(voided.featuredActions).toEqual([{ identifier: "offers", type: "membershipBenefits", url: "https://issuer.example/offers" }]);
    expect(json({ ...live, voided: true, featuredActions: [{ id: "feed", type: "addToBalance", link: "act" }] })).not.toHaveProperty("featuredActions");
    // What the provider renders for a superseded serial carries none at all.
    const superseded = supersededContent(live, "transfer");
    expect(superseded.featuredActions).toBeUndefined();
    expect(json(superseded)).not.toHaveProperty("featuredActions");
  });
});

describe("posterGeneric (iOS 27)", () => {
  const opts = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
  const poster = (overrides: Partial<PassContent> = {}) =>
    content({
      style: "posterGeneric",
      header: [{ key: "no", label: "NO.", value: 412 }],
      primary: [
        { key: "bal", label: "BALANCE", value: "12" },
        { key: "tier", label: "TIER", value: "Gold" },
      ],
      secondary: [{ key: "st", label: "STATUS", value: "Active" }],
      footer: [{ key: "mood", label: "", value: "All good." }],
      images: { icon: { data: TINY_PNG }, logo: { data: TINY_PNG }, primaryLogo: { data: TINY_PNG }, artwork: { data: TINY_PNG }, hero: { data: TINY_PNG } },
      ...overrides,
    });

  it("emits the poster dictionary AND a generic fallback on the same pass", () => {
    const json = toPassJson(poster(), opts) as Record<string, any>;
    expect(Object.keys(json.posterGeneric).sort()).toEqual(["backFields", "footerFields", "headerFields", "primaryFields"]);
    expect(json.posterGeneric.headerFields.map((f: any) => f.key)).toEqual(["no"]);
    expect(json.posterGeneric.primaryFields.map((f: any) => f.key)).toEqual(["bal", "tier"]);
    expect(json.posterGeneric.footerFields).toEqual([{ key: "mood", label: "", value: "All good." }]);
    // The fallback is the full legacy layout, secondary row included; the poster face has no such row.
    expect(json.generic.secondaryFields.map((f: any) => f.key)).toEqual(["st"]);
    expect(json.generic.backFields[0].key).toBe("act");
    expect(json.posterGeneric.backFields).toEqual(json.generic.backFields);
    expect(json.storeCard).toBeUndefined();
  });

  it("uses the requested fallback style", () => {
    const json = toPassJson(poster({ posterFallback: "storeCard" }), opts) as Record<string, any>;
    expect(json.storeCard).toBeDefined();
    expect(json.generic).toBeUndefined();
  });

  it("refuses more than Apple's poster face shows, instead of letting the device drop fields", () => {
    expect(() => toPassJson(poster({ header: [{ key: "a", label: "A", value: 1 }, { key: "b", label: "B", value: 2 }] }), opts)).toThrow(/one header field/);
    expect(() => toPassJson(poster({ primary: ["a", "b", "c", "d", "e"].map((k) => ({ key: k, label: k, value: k })) }), opts)).toThrow(/four primary fields/);
    expect(() => toPassJson(poster({ footer: [{ key: "f1", label: "", value: "x" }, { key: "f2", label: "", value: "y" }] }), opts)).toThrow(/one footer field/);
  });

  it("refuses a footer on a style that has no footer row", () => {
    expect(() => toPassJson(content({ footer: [{ key: "f", label: "", value: "x" }] }), opts)).toThrow(/footer fields exist only on the posterGeneric style/);
  });

  it("refuses a footer key that collides with another field", () => {
    expect(() => toPassJson(poster({ footer: [{ key: "bal", label: "", value: "x" }] }), opts)).toThrow(/duplicate pass field key "bal"/);
  });

  it("ships artwork and primaryLogo plus the fallback style's own images", async () => {
    const withStoreCard = await passImages(poster({ posterFallback: "storeCard" }));
    expect(Object.keys(withStoreCard).sort()).toEqual(["artwork.png", "icon.png", "logo.png", "primaryLogo.png", "strip.png"]);
    const withGeneric = await passImages(poster());
    expect(Object.keys(withGeneric).sort()).toEqual(["artwork.png", "icon.png", "logo.png", "primaryLogo.png"]);
  });

  it("signs a poster pass whose emitted bundle carries both dictionaries and the footer", async () => {
    const bytes = await buildPkpass(poster(), { ...opts, certificates: { wwdr: certs.wwdr, signerCert: certs.signerCert, signerKey: certs.signerKey } });
    const files = unzip(bytes);
    const json = JSON.parse(files["pass.json"]!.toString("utf8"));
    expect(json.posterGeneric.footerFields[0].key).toBe("mood");
    expect(json.posterGeneric.primaryFields.map((f: any) => f.key)).toEqual(["bal", "tier"]);
    expect(json.generic.secondaryFields[0].key).toBe("st");
    expect(files["artwork.png"]).toBeDefined();
    expect(files["primaryLogo.png"]).toBeDefined();
  });
});

describe("buildPkpass", () => {
  it("refuses a signer certificate issued for another pass type or team", async () => {
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
    const wrongType = makeTestCerts({ passTypeId: "pass.example.other" });
    await expect(
      buildPkpass(content(), { ...base, certificates: { wwdr: wrongType.wwdr, signerCert: wrongType.signerCert, signerKey: wrongType.signerKey } }),
    ).rejects.toThrow(/pass type "pass.example.other"/);
    const wrongTeam = makeTestCerts({ teamId: "OTHERTEAM1" });
    await expect(
      buildPkpass(content(), { ...base, certificates: { wwdr: wrongTeam.wwdr, signerCert: wrongTeam.signerCert, signerKey: wrongTeam.signerKey } }),
    ).rejects.toThrow(/team "OTHERTEAM1"/);
  });

  it("refuses a signer certificate with no subject UID: it is not a Pass Type ID certificate", async () => {
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
    const bare = makeTestCerts({ bare: true });
    expect(() => validateSignerCertificate(bare.signerCert, base)).toThrow(/no subject UID/);
    await expect(buildPkpass(content(), { ...base, certificates: { wwdr: bare.wwdr, signerCert: bare.signerCert, signerKey: bare.signerKey } })).rejects.toThrow(
      /no subject UID/,
    );
  });

  it("refuses an expired or not yet valid signer certificate, by an injectable clock", async () => {
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
    const day = 24 * 3600_000;
    const expired = makeTestCerts({ notBefore: new Date(Date.now() - 400 * day), notAfter: new Date(Date.now() - 30 * day) });
    expect(() => validateSignerCertificate(expired.signerCert, base)).toThrow(/expired on .*renew/);
    await expect(
      buildPkpass(content(), { ...base, certificates: { wwdr: expired.wwdr, signerCert: expired.signerCert, signerKey: expired.signerKey } }),
    ).rejects.toThrow(/expired/);
    // The same certificate was fine while it was valid.
    expect(() => validateSignerCertificate(expired.signerCert, base, { now: new Date(Date.now() - 100 * day) })).not.toThrow();

    const future = makeTestCerts({ notBefore: new Date(Date.now() + 30 * day), notAfter: new Date(Date.now() + 400 * day) });
    expect(() => validateSignerCertificate(future.signerCert, base)).toThrow(/not valid until/);
    await expect(
      buildPkpass(content(), { ...base, certificates: { wwdr: future.wwdr, signerCert: future.signerCert, signerKey: future.signerKey } }),
    ).rejects.toThrow(/not valid until/);
    expect(() => validateSignerCertificate(future.signerCert, base, { now: new Date(Date.now() + 60 * day) })).not.toThrow();
    // Boundaries: valid at notBefore, invalid just past notAfter.
    const valid = makeTestCerts();
    const notBefore = new Date(valid.signer.validity.notBefore);
    const notAfter = new Date(valid.signer.validity.notAfter);
    expect(() => validateSignerCertificate(valid.signerCert, base, { now: notBefore })).not.toThrow();
    expect(() => validateSignerCertificate(valid.signerCert, base, { now: new Date(notBefore.getTime() - 1000) })).toThrow(/not valid until/);
    expect(() => validateSignerCertificate(valid.signerCert, base, { now: new Date(notAfter.getTime() + 1000) })).toThrow(/expired/);
    // buildPkpass takes the same clock.
    await expect(
      buildPkpass(content(), { ...base, certificates: { wwdr: valid.wwdr, signerCert: valid.signerCert, signerKey: valid.signerKey }, now: new Date(notAfter.getTime() + day) }),
    ).rejects.toThrow(/expired/);
  });

  it("refuses a signer key that is not the certificate's own, and accepts the right one, encrypted or not", async () => {
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM };
    const wrongKey = makeTestCerts({ mismatchedKey: true });
    expect(() => validateSignerCertificate(wrongKey.signerCert, base, { signerKey: wrongKey.signerKey })).toThrow(/not the private key of the signer certificate/);
    await expect(
      buildPkpass(content(), { ...base, certificates: { wwdr: wrongKey.wwdr, signerCert: wrongKey.signerCert, signerKey: wrongKey.signerKey } }),
    ).rejects.toThrow(/not the private key/);
    // Without the key nothing about it is checked (the certificate alone is fine).
    expect(() => validateSignerCertificate(wrongKey.signerCert, base)).not.toThrow();
    // The matching key passes, as bytes too.
    const good = makeTestCerts();
    expect(() => validateSignerCertificate(good.signerCert, base, { signerKey: good.signerKey })).not.toThrow();
    expect(() => validateSignerCertificate(new TextEncoder().encode(good.signerCert), base, { signerKey: new TextEncoder().encode(good.signerKey) })).not.toThrow();
    // An encrypted key needs its passphrase, and a wrong one is reported as unreadable, not as a mismatch.
    const encrypted = makeTestCerts({ keyPassphrase: "s3cret" });
    expect(() => validateSignerCertificate(encrypted.signerCert, base, { signerKey: encrypted.signerKey, signerKeyPassphrase: "s3cret" })).not.toThrow();
    expect(() => validateSignerCertificate(encrypted.signerCert, base, { signerKey: encrypted.signerKey })).toThrow(/could not be read/);
    expect(() => validateSignerCertificate(encrypted.signerCert, base, { signerKey: encrypted.signerKey, signerKeyPassphrase: "wrong" })).toThrow(/could not be read/);
    const bytes = await buildPkpass(content(), {
      ...base,
      certificates: { wwdr: encrypted.wwdr, signerCert: encrypted.signerCert, signerKey: encrypted.signerKey, signerKeyPassphrase: "s3cret" },
    });
    expect(Object.keys(unzip(bytes))).toContain("signature");
  });

  it("produces a signed bundle whose manifest covers every file", async () => {
    const bytes = await buildPkpass(content(), { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs });
    const files = unzip(bytes);
    expect(Object.keys(files).sort()).toEqual(
      ["icon.png", "logo.png", "logo@2x.png", "manifest.json", "pass.json", "signature", "strip.png"].sort(),
    );
    const manifest = JSON.parse(files["manifest.json"]!.toString()) as Record<string, string>;
    const covered = Object.keys(files).filter((n) => n !== "manifest.json" && n !== "signature");
    expect(Object.keys(manifest).sort()).toEqual(covered.sort());
    for (const name of covered) {
      expect(manifest[name]).toBe(createHash("sha1").update(files[name]!).digest("hex"));
    }
    const pass = JSON.parse(files["pass.json"]!.toString());
    expect(pass.serialNumber).toBe("s3r1al");
    expect(pass.storeCard.primaryFields[0].changeMessage).toBe("Balance is now %@");

    // The signature is a detached PKCS#7 by the signer certificate.
    const p7 = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(files["signature"]!.toString("binary"))) as forge.pkcs7.PkcsSignedData;
    const signerPem = forge.pki.certificateToPem(certs.signer);
    expect(p7.certificates.map((c) => forge.pki.certificateToPem(c))).toContain(signerPem);
  });

  it("signs a headline-only pass (the synthesized field survives signing)", async () => {
    const files = unzip(
      await buildPkpass(content({ primary: [], headline: "Hello" }), { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs }),
    );
    expect(JSON.parse(files["pass.json"]!.toString()).storeCard.primaryFields).toEqual([{ key: "headline", label: "", value: "Hello" }]);
  });

  it("ships no strip on generic, which has none", async () => {
    const files = unzip(await buildPkpass(content({ style: "generic" }), { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs }));
    expect(files["strip.png"]).toBeUndefined();
  });

  it("uses fallback images and refuses a pass with no icon", async () => {
    const noImages = content({ images: undefined });
    await expect(buildPkpass(noImages, { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs })).rejects.toThrow(/icon/);
    const files = unzip(
      await buildPkpass(noImages, { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs, images: { icon: { data: TINY_PNG } } }),
    );
    expect(files["icon.png"]).toBeDefined();
  });

  it("fetches url images with a size cap and PNG check", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (url: string) => {
      seen.push(url);
      if (url.endsWith("big.png")) return new Response(new Uint8Array(4096), { headers: { "content-length": "4096" } });
      if (url.endsWith("jpeg.png")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0x00]));
      return new Response(TINY_PNG);
    }) as unknown as typeof fetch;
    const base = { passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs };
    const files = unzip(
      await buildPkpass(content({ images: { icon: { url: "https://cdn.example/icon.png" } } }), { ...base, imageFetch: { fetch: fakeFetch, lookup: publicDns } }),
    );
    expect(Buffer.from(files["icon.png"]!).equals(Buffer.from(TINY_PNG))).toBe(true);
    expect(seen).toEqual(["https://cdn.example/icon.png"]);
    await expect(
      buildPkpass(content({ images: { icon: { url: "https://cdn.example/big.png" } } }), { ...base, imageFetch: { fetch: fakeFetch, lookup: publicDns, maxBytes: 1024 } }),
    ).rejects.toThrow(/cap/);
    await expect(
      buildPkpass(content({ images: { icon: { url: "https://cdn.example/jpeg.png" } } }), { ...base, imageFetch: { fetch: fakeFetch, lookup: publicDns } }),
    ).rejects.toThrow(/PNG/);
    await expect(
      buildPkpass(content({ images: { icon: { url: "file:///etc/passwd" } } }), { ...base, imageFetch: { fetch: fakeFetch, lookup: publicDns } }),
    ).rejects.toThrow(/https/);
  });

  it("refuses image destinations on private networks, on every redirect hop (SSRF)", async () => {
    const seen: string[] = [];
    const fakeFetch = (async (url: string) => {
      seen.push(url);
      if (url.endsWith("/bounce.png")) return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } });
      if (url.endsWith("/bounce-internal.png")) return new Response(null, { status: 302, headers: { location: "https://internal.example/x.png" } });
      if (url.endsWith("/hop.png")) return new Response(null, { status: 301, headers: { location: "/icon.png" } });
      return new Response(TINY_PNG);
    }) as unknown as typeof fetch;
    const dns = async (host: string) => (host === "internal.example" ? ["10.0.0.5"] : host === "mixed.example" ? ["93.184.216.34", "127.0.0.1"] : ["93.184.216.34"]);
    const go = (url: string, extra: Record<string, unknown> = {}) => fetchImage(url, { fetch: fakeFetch, lookup: dns, ...extra });
    await expect(go("http://cdn.example/icon.png")).rejects.toThrow(/https/);
    for (const url of [
      "https://127.0.0.1/x.png",
      "https://169.254.169.254/x.png",
      "https://[::1]/x.png",
      "https://[::ffff:10.0.0.1]/x.png",
      "https://localhost/x.png",
      "https://internal.example/x.png",
      "https://mixed.example/x.png",
    ]) {
      await expect(go(url)).rejects.toThrow(/private/);
    }
    await expect(go("https://cdn.example/bounce.png")).rejects.toThrow(/https/);
    await expect(go("https://cdn.example/bounce-internal.png")).rejects.toThrow(/private/);
    expect(seen).not.toContain("https://internal.example/x.png");
    // A public relative redirect is followed, and re-checked.
    expect(isPng(await go("https://cdn.example/hop.png"))).toBe(true);
    // Development escape hatch.
    expect(isPng(await go("http://localhost:3000/icon.png", { allowPrivateNetwork: true }))).toBe(true);
    expect(isPrivateAddress("8.8.8.8")).toBe(false);
    expect(isPrivateAddress("2606:4700::1111")).toBe(false);
  });
});

describe("PassKit web service", () => {
  const BASE = "https://issuer.example/wallet/apple";
  async function setup() {
    const store = new MemoryApplePassStore();
    const record = newPassRecord("s3r1al", OWNER_A);
    await store.putPass(record);
    const built: Array<{ retired: boolean; token: string }> = [];
    const handler = applePassKitWebService({
      store,
      passTypeIdentifier: PASS_TYPE,
      basePath: "/wallet/apple",
      buildPass: async (a) => {
        built.push({ retired: a.retired, token: a.authenticationToken });
        return new Uint8Array([1, 2, 3]);
      },
    });
    const call = (method: string, path: string, init: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
      handler(
        new Request(`${BASE}${path}`, {
          method,
          headers: {
            ...(init.token ? { authorization: `ApplePass ${init.token}` } : {}),
            ...(init.body ? { "content-type": "application/json" } : {}),
            ...init.headers,
          },
          body: init.body ? JSON.stringify(init.body) : undefined,
        }),
      );
    return { store, record, call, built };
  }
  const regPath = `/v1/devices/dev1/registrations/${PASS_TYPE}/s3r1al`;

  it("refuses a missing or wrong token with 401, and an unknown serial identically", async () => {
    const { call } = await setup();
    expect((await call("POST", regPath, { body: { pushToken: PUSH_TOKEN } })).status).toBe(401);
    expect((await call("POST", regPath, { token: "wrong".repeat(9), body: { pushToken: PUSH_TOKEN } })).status).toBe(401);
    expect((await call("GET", `/v1/passes/${PASS_TYPE}/nope`, { token: "x".repeat(43) })).status).toBe(401);
  });

  it("registers with 201, then 200 for the same device, and rejects a malformed push token", async () => {
    const { call, record, store } = await setup();
    expect((await call("POST", regPath, { token: record.authenticationToken, body: { pushToken: "zz" } })).status).toBe(400);
    expect((await call("POST", regPath, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN } })).status).toBe(201);
    expect((await call("POST", regPath, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN } })).status).toBe(200);
    expect(await store.pushTokensForSerial(PASS_TYPE, "s3r1al")).toEqual([PUSH_TOKEN]);
  });

  it("refuses a device id that is too long or not path-safe, and stores nothing", async () => {
    const { call, record, store } = await setup();
    for (const device of ["d".repeat(65), "dev%20ice", "dev.ice"]) {
      const res = await call("POST", `/v1/devices/${device}/registrations/${PASS_TYPE}/s3r1al`, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN } });
      expect(res.status, device).toBe(400);
    }
    expect(await store.pushTokensForSerial(PASS_TYPE, "s3r1al")).toEqual([]);
  });

  it("keeps at most MAX_REGISTRATIONS_PER_PASS devices per pass by refusing newcomers, never evicting", async () => {
    const { call, record, store } = await setup();
    const tok = (i: number) => i.toString(16).padStart(64, "0");
    for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS; i++) {
      const res = await call("POST", `/v1/devices/dev${i}/registrations/${PASS_TYPE}/s3r1al`, { token: record.authenticationToken, body: { pushToken: tok(i) } });
      expect([200, 201]).toContain(res.status);
    }
    // A forwarded copy carries the same token: it cannot push the holder's devices out.
    for (let i = 0; i < 3; i++) {
      const res = await call("POST", `/v1/devices/intruder${i}/registrations/${PASS_TYPE}/s3r1al`, { token: record.authenticationToken, body: { pushToken: tok(100 + i) } });
      expect(res.status).toBe(403);
    }
    const kept = await store.pushTokensForSerial(PASS_TYPE, "s3r1al");
    expect(kept).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
    expect(kept).toContain(tok(0));
    expect(kept).not.toContain(tok(100));
    // A known device re-registering at the cap rotates its token and evicts nobody.
    const again = await call("POST", `/v1/devices/dev3/registrations/${PASS_TYPE}/s3r1al`, { token: record.authenticationToken, body: { pushToken: tok(900) } });
    expect(again.status).toBe(200);
    const after = await store.pushTokensForSerial(PASS_TYPE, "s3r1al");
    expect(after).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
    expect(after).toContain(tok(900));
    expect(after).not.toContain(tok(3));
    expect(after).toContain(tok(0));
  });

  it("caps the pass of another serial independently", async () => {
    const store = new MemoryApplePassStore();
    const tok = (i: number) => i.toString(16).padStart(64, "0");
    const results = [];
    for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS + 5; i++) results.push(await store.register({ deviceLibraryIdentifier: `a${i}`, passTypeIdentifier: PASS_TYPE, serial: "one", pushToken: tok(i) }));
    expect(results.filter((r) => r === "full")).toHaveLength(5);
    expect(await store.register({ deviceLibraryIdentifier: "b0", passTypeIdentifier: PASS_TYPE, serial: "two", pushToken: tok(500) })).toBe(true);
    expect(await store.pushTokensForSerial(PASS_TYPE, "one")).toHaveLength(MAX_REGISTRATIONS_PER_PASS);
    expect(await store.pushTokensForSerial(PASS_TYPE, "two")).toEqual([tok(500)]);
  });

  it("supersede frees the slots but keeps the old devices listed, and pushed within the window", async () => {
    const store = new MemoryApplePassStore();
    const tok = (i: number) => i.toString(16).padStart(64, "0");
    for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS; i++) await store.register({ deviceLibraryIdentifier: `old${i}`, passTypeIdentifier: PASS_TYPE, serial: "one", pushToken: tok(i) });
    expect(await store.register({ deviceLibraryIdentifier: "new0", passTypeIdentifier: PASS_TYPE, serial: "one", pushToken: tok(50) })).toBe("full");
    await store.supersede(PASS_TYPE, "one");
    expect(await store.register({ deviceLibraryIdentifier: "new0", passTypeIdentifier: PASS_TYPE, serial: "one", pushToken: tok(50) })).toBe(true);
    // The superseded devices still answer the list call, so their pass can refresh.
    expect(await store.serialsForDevice("old0", PASS_TYPE)).toEqual(["one"]);
    const pushed = await store.pushTokensForSerial(PASS_TYPE, "one");
    expect(pushed).toContain(tok(0));
    expect(pushed).toContain(tok(50));
    expect(pushed.length).toBeLessThanOrEqual(MAX_PUSH_TOKENS_PER_PASS);
    // A superseded device that adds the current pass rejoins the live set.
    expect(await store.register({ deviceLibraryIdentifier: "old0", passTypeIdentifier: PASS_TYPE, serial: "one", pushToken: tok(60) })).toBe(false);
    // Past the window the superseded rows stop receiving pushes.
    const realNow = Date.now;
    Date.now = () => realNow() + SUPERSEDED_PUSH_WINDOW_MS + 1000;
    try {
      const later = await store.pushTokensForSerial(PASS_TYPE, "one");
      expect(later.sort()).toEqual([tok(50), tok(60)].sort());
      expect(await store.serialsForDevice("old1", PASS_TYPE)).toEqual(["one"]);
    } finally {
      Date.now = realNow;
    }
  });

  it("answers 404 for another pass type", async () => {
    const { call, record } = await setup();
    const res = await call("POST", `/v1/devices/dev1/registrations/pass.other/s3r1al`, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN } });
    expect(res.status).toBe(404);
  });

  it("lists serials updated since the tag, 204 when none", async () => {
    const { call, record, store } = await setup();
    const listPath = `/v1/devices/dev1/registrations/${PASS_TYPE}`;
    expect((await call("GET", listPath)).status).toBe(204);
    await call("POST", regPath, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN } });
    const first = await call("GET", listPath);
    expect(first.status).toBe(200);
    const body = (await first.json()) as { serialNumbers: string[]; lastUpdated: string };
    expect(body.serialNumbers).toEqual(["s3r1al"]);
    expect((await call("GET", `${listPath}?passesUpdatedSince=${body.lastUpdated}`)).status).toBe(204);
    await store.putPass({ ...record, updatedAt: new Date(Number(body.lastUpdated) + 5) });
    const again = (await (await call("GET", `${listPath}?passesUpdatedSince=${body.lastUpdated}`)).json()) as { serialNumbers: string[] };
    expect(again.serialNumbers).toEqual(["s3r1al"]);
  });

  it("serves the latest pass with Last-Modified, and 304 when not modified", async () => {
    const { call, record, built } = await setup();
    const path = `/v1/passes/${PASS_TYPE}/s3r1al`;
    const res = await call("GET", path, { token: record.authenticationToken });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(PKPASS_MEDIA_TYPE);
    const lastModified = res.headers.get("last-modified")!;
    expect(lastModified).toBe(record.updatedAt.toUTCString());
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(built).toEqual([{ retired: false, token: record.authenticationToken }]);
    const cached = await call("GET", path, { token: record.authenticationToken, headers: { "if-modified-since": lastModified } });
    expect(cached.status).toBe(304);
    const stale = await call("GET", path, {
      token: record.authenticationToken,
      headers: { "if-modified-since": new Date(record.updatedAt.getTime() - 5000).toUTCString() },
    });
    expect(stale.status).toBe(200);
  });

  // ERC-8426 asks an issuer to evaluate If-None-Match as well as
  // If-Modified-Since (RFC 9110, Section 13). The tag comes from the same
  // value as Last-Modified, the record's updatedAt, and from the token.
  describe("If-None-Match", () => {
    const path = `/v1/passes/${PASS_TYPE}/s3r1al`;

    it("answers a matching tag 304 without building, and a tag that does not match 200", async () => {
      const { call, record, built } = await setup();
      const res = await call("GET", path, { token: record.authenticationToken });
      const etag = res.headers.get("etag")!;
      expect(etag).toMatch(/^"[0-9a-f]{32}"$/);
      expect(etag).toBe(passEtag(record, record.authenticationToken, false));
      const cached = await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": etag } });
      expect(cached.status).toBe(304);
      expect(cached.headers.get("etag")).toBe(etag);
      expect(cached.headers.get("last-modified")).toBe(record.updatedAt.toUTCString());
      expect(built).toHaveLength(1);
      // A list, and a weak tag, compare the same way (RFC 9110, 13.1.2).
      expect((await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": `"other", W/${etag}` } })).status).toBe(304);
      for (const stale of ['"0123456789abcdef0123456789abcdef"', "garbage", etag.slice(1, -1), ""]) {
        expect((await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": stale } })).status, stale).toBe(200);
      }
    });

    it("changes with every update, even two inside one second, where If-Modified-Since cannot tell them apart", async () => {
      const { call, record, store } = await setup();
      const first = (await call("GET", path, { token: record.authenticationToken })).headers;
      const bumped = { ...record, updatedAt: new Date(record.updatedAt.getTime() + 1) };
      await store.putPass(bumped);
      const res = await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": first.get("etag")! } });
      expect(res.status).toBe(200);
      expect(res.headers.get("etag")).not.toBe(first.get("etag"));
    });

    it("wins over If-Modified-Since when both are sent", async () => {
      const { call, record } = await setup();
      const etag = (await call("GET", path, { token: record.authenticationToken })).headers.get("etag")!;
      const fresh = record.updatedAt.toUTCString();
      const old = new Date(record.updatedAt.getTime() - 60_000).toUTCString();
      // The tag does not match: 200, although the date alone would say not modified.
      expect((await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": '"nope"', "if-modified-since": fresh } })).status).toBe(200);
      // The tag matches: 304, although the date alone would say modified.
      expect((await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": etag, "if-modified-since": old } })).status).toBe(304);
    });

    it("a superseded pass has its own tag: the live pass's tag never earns a retired token a 304", async () => {
      const { call, record, store, built } = await setup();
      const liveTag = (await call("GET", path, { token: record.authenticationToken })).headers.get("etag")!;
      const next = rotatedRecord(record, OWNER_B);
      await store.putPass(next);
      // The old device still holds the live pass and its tag.
      const res = await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": liveTag, "if-modified-since": new Date(Date.now() + 60_000).toUTCString() } });
      expect(res.status).toBe(200);
      expect(built.at(-1)).toEqual({ retired: true, token: record.authenticationToken });
      const supersededTag = res.headers.get("etag")!;
      expect(supersededTag).not.toBe(liveTag);
      // Once it holds the superseded rendering, a repeat is not rebuilt.
      const again = await call("GET", path, { token: record.authenticationToken, headers: { "if-none-match": supersededTag } });
      expect(again.status).toBe(304);
      expect(built).toHaveLength(2);
      // Neither tag is the new holder's.
      const current = await call("GET", path, { token: next.authenticationToken, headers: { "if-none-match": `${liveTag}, ${supersededTag}` } });
      expect(current.status).toBe(200);
      expect(current.headers.get("etag")).not.toBe(supersededTag);
    });
  });

  it("serves a retired token the superseded rendering, lets it unregister, never register", async () => {
    const { call, record, store, built } = await setup();
    await call("POST", regPath, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN } });
    const next = rotatedRecord(record, OWNER_B);
    await store.putPass(next);
    const res = await call("GET", `/v1/passes/${PASS_TYPE}/s3r1al`, { token: record.authenticationToken });
    expect(res.status).toBe(200);
    expect(built.at(-1)).toEqual({ retired: true, token: record.authenticationToken });
    const reg2 = `/v1/devices/dev2/registrations/${PASS_TYPE}/s3r1al`;
    expect((await call("POST", reg2, { token: record.authenticationToken, body: { pushToken: "b".repeat(64) } })).status).toBe(401);
    expect((await call("DELETE", regPath, { token: record.authenticationToken })).status).toBe(200);
    expect(await store.pushTokensForSerial(PASS_TYPE, "s3r1al")).toEqual([]);
  });

  it("accepts device logs unauthenticated and sanitizes them", async () => {
    const lines: string[][] = [];
    const handler = applePassKitWebService({
      store: new MemoryApplePassStore(),
      passTypeIdentifier: PASS_TYPE,
      buildPass: async () => new Uint8Array(),
      onLog: (l) => lines.push(l),
    });
    const res = await handler(
      new Request("https://issuer.example/v1/log", {
        method: "POST",
        body: JSON.stringify({ logs: ["a\nforged line", 7, "x".repeat(1000), ...Array(30).fill("y")] }),
      }),
    );
    expect(res.status).toBe(200);
    expect(lines[0]![0]).toBe("a forged line");
    expect(lines[0]![1]).toHaveLength(300);
    expect(lines[0]!.length).toBeLessThanOrEqual(20);
  });

  it("caps pre-auth bodies: the unauthenticated log route and registration", async () => {
    const lines: string[][] = [];
    const handler = applePassKitWebService({
      store: new MemoryApplePassStore(),
      passTypeIdentifier: PASS_TYPE,
      buildPass: async () => new Uint8Array(),
      onLog: (l) => lines.push(l),
    });
    const big = JSON.stringify({ logs: ["x".repeat(MAX_LOG_BODY_BYTES)] });
    expect((await handler(new Request("https://issuer.example/v1/log", { method: "POST", body: big }))).status).toBe(413);
    // No Content-Length: the cap is enforced while streaming.
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < 40; i++) c.enqueue(new Uint8Array(1024).fill(0x20));
        c.close();
      },
    });
    const streamed = new Request("https://issuer.example/v1/log", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    expect(streamed.headers.get("content-length")).toBeNull();
    expect((await handler(streamed)).status).toBe(413);
    expect(lines).toEqual([]);

    const { call, record } = await setup();
    const res = await call("POST", regPath, { token: record.authenticationToken, body: { pushToken: PUSH_TOKEN, pad: "y".repeat(4096) } });
    expect(res.status).toBe(413);
  });
});

describe("APNs client", () => {
  interface Seen {
    path: string;
    topic: string | undefined;
    pushType: string | undefined;
    authorization: string | undefined;
    body: string;
  }

  let server: http2.Http2Server;
  let origin: string;
  const seen: Seen[] = [];
  const GONE = "d".repeat(64);
  let ecPublicPem: string;
  let ecPrivatePem: string;
  /// Answers the stand-in gateway gives a token before its default 200, in
  ///  order: an APNs status and reason, or "stall" for no answer.
  const script = new Map<string, Array<{ status: number; reason: string } | "stall">>();
  const sendsTo = (token: string) => seen.filter((s) => s.path.endsWith(token)).length;
  const client = (extra: Partial<Parameters<typeof createApnsClient>[0]> = {}) =>
    createApnsClient({
      keyId: "KEY1234567",
      teamId: TEAM,
      privateKeyP8: ecPrivatePem,
      origin,
      passTypeIdentifier: PASS_TYPE,
      retry: { baseDelayMs: 5 },
      ...extra,
    } as Parameters<typeof createApnsClient>[0]);

  beforeAll(async () => {
    const ec = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    ecPrivatePem = ec.privateKey;
    ecPublicPem = ec.publicKey;
    // Cleartext HTTP/2 stands in for the gateway; the request shape is identical.
    server = http2.createServer();
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.setEncoding("utf8");
      stream.on("data", (c: string) => (body += c));
      stream.on("end", () => {
        const path = String(headers[":path"]);
        seen.push({
          path,
          topic: headers["apns-topic"] as string | undefined,
          pushType: headers["apns-push-type"] as string | undefined,
          authorization: headers.authorization as string | undefined,
          body,
        });
        const scripted = script.get(path.slice("/3/device/".length))?.shift();
        if (scripted === "stall") {
          // No answer at all: the client's stream timeout is the only way out.
        } else if (scripted) {
          stream.respond({ ":status": scripted.status, "content-type": "application/json" });
          stream.end(JSON.stringify({ reason: scripted.reason }));
        } else if (path.endsWith(GONE)) {
          stream.respond({ ":status": 410, "content-type": "application/json" });
          stream.end(JSON.stringify({ reason: "Unregistered", timestamp: Date.now() }));
        } else {
          stream.respond({ ":status": 200, "apns-id": "x" });
          stream.end();
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    server.close();
  });

  it("pushes an empty payload on the pass type topic with an ES256 provider token", async () => {
    seen.length = 0;
    const apns = createApnsClient({ keyId: "KEY1234567", teamId: TEAM, privateKeyP8: ecPrivatePem, origin, passTypeIdentifier: PASS_TYPE });
    const out = await apns.send(["c".repeat(64), "c".repeat(64)]);
    expect(out).toEqual([{ token: "c".repeat(64), ok: true, status: 200, attempts: 1 }]);
    expect(seen).toHaveLength(1);
    const s = seen[0]!;
    expect(s.path).toBe(`/3/device/${"c".repeat(64)}`);
    expect(s.topic).toBe(PASS_TYPE);
    expect(s.pushType).toBe("background");
    expect(s.body).toBe("{}");
    const m = /^bearer (.+)$/.exec(s.authorization ?? "");
    expect(m).not.toBeNull();
    const jwt = m![1]!;
    expect(decodeProtectedHeader(jwt)).toEqual({ alg: "ES256", kid: "KEY1234567" });
    const { payload } = await jwtVerify(jwt, await importSPKI(ecPublicPem, "ES256"), { issuer: TEAM });
    expect(typeof payload.iat).toBe("number");

    // The token and the session are both reused across batches.
    await apns.send(["e".repeat(64)]);
    expect(seen[1]!.authorization).toBe(s.authorization);
    expect(apns.connects).toBe(1);
    apns.close();
  });

  it("drops a push token on 410 Unregistered and keeps the rest", async () => {
    const store = new MemoryApplePassStore();
    await store.register({ deviceLibraryIdentifier: "d1", passTypeIdentifier: PASS_TYPE, serial: "s", pushToken: GONE });
    await store.register({ deviceLibraryIdentifier: "d2", passTypeIdentifier: PASS_TYPE, serial: "s", pushToken: PUSH_TOKEN });
    const apns = createApnsClient({ keyId: "KEY1234567", teamId: TEAM, privateKeyP8: ecPrivatePem, origin, passTypeIdentifier: PASS_TYPE, store });
    const out = await apns.pushPassUpdate("s");
    expect(out.find((o) => o.token === GONE)).toMatchObject({ ok: false, status: 410, reason: "Unregistered" });
    expect(out.find((o) => o.token === PUSH_TOKEN)).toMatchObject({ ok: true });
    expect(await store.pushTokensForSerial(PASS_TYPE, "s")).toEqual([PUSH_TOKEN]);
    apns.close();
  });

  it("settles every token when the gateway is unreachable", async () => {
    const apns = createApnsClient({
      keyId: "K",
      teamId: TEAM,
      privateKeyP8: ecPrivatePem,
      origin: "http://127.0.0.1:1",
      passTypeIdentifier: PASS_TYPE,
      connectTimeoutMs: 2000,
      retry: { baseDelayMs: 5 },
    });
    const out = await apns.send([PUSH_TOKEN]);
    expect(out).toHaveLength(1);
    // Every attempt failed to connect; a later push may land.
    expect(out[0]).toMatchObject({ ok: false, attempts: 3, retryable: true });
    expect(out[0]!.reason).toMatch(/^connect/);
  });

  // The default is one send per push, exactly as before 0.4.0.
  it("sends each push once unless retry is asked for, and still says what a later push can fix", async () => {
    seen.length = 0;
    const token = "7a".repeat(32);
    script.set(token, ["stall"]);
    const apns = client({ retry: undefined, streamTimeoutMs: 150 });
    const out = await apns.send([token]);
    expect(out).toEqual([{ token, ok: false, reason: "stream timeout", attempts: 1, retryable: true, retryAfterSeconds: APNS_RETRY_AFTER_SECONDS.noAnswer }]);
    expect(sendsTo(token)).toBe(1);
    const off = client({ retry: false, streamTimeoutMs: 150 });
    script.set(token, ["stall"]);
    expect((await off.send([token]))[0]).toMatchObject({ ok: false, attempts: 1 });
    apns.close();
    off.close();
  });

  it("with retry on, resends a push that got no answer", async () => {
    seen.length = 0;
    const token = "3c".repeat(32);
    script.set(token, ["stall"]);
    const apns = client({ retry: { baseDelayMs: 5 }, streamTimeoutMs: 150 });
    const out = await apns.send([token, PUSH_TOKEN]);
    expect(out.find((o) => o.token === token)).toEqual({ token, ok: true, status: 200, attempts: 2 });
    // The token that landed first is not sent again.
    expect(out.find((o) => o.token === PUSH_TOKEN)).toEqual({ token: PUSH_TOKEN, ok: true, status: 200, attempts: 1 });
    expect(sendsTo(PUSH_TOKEN)).toBe(1);
    apns.close();
  });

  it("an undefined member of retry means its default, never a single send", async () => {
    seen.length = 0;
    const token = "2b".repeat(32);
    script.set(token, ["stall", "stall", "stall", "stall"]);
    const apns = client({ retry: { attempts: undefined, baseDelayMs: 5, maxDelayMs: undefined, maxAddedMs: undefined }, streamTimeoutMs: 60 });
    const out = await apns.send([token]);
    expect(out[0]).toMatchObject({ ok: false, attempts: DEFAULT_APNS_RETRY.attempts, retryable: true });
    expect(sendsTo(token)).toBe(3);
    script.delete(token);
    apns.close();
  });

  it("stops resending once the added time is spent", async () => {
    seen.length = 0;
    const token = "8b".repeat(32);
    script.set(token, ["stall", "stall", "stall", "stall", "stall", "stall"]);
    // Ten attempts allowed, but only 100 ms of added time: the first resend
    // (after 20 ms) starts, the next would start past the cap and is not made.
    const apns = client({ retry: { attempts: 10, baseDelayMs: 20, maxAddedMs: 100 }, streamTimeoutMs: 120 });
    const started = Date.now();
    const out = await apns.send([token]);
    expect(out[0]).toMatchObject({ ok: false, attempts: 2, retryable: true });
    expect(Date.now() - started).toBeLessThan(1500);
    script.delete(token);
    apns.close();
  });

  // Apple, "Handling notification responses from APNs": 429 is "too many
  // requests for the same device token", "You can retry with a delay", and "an
  // error code beginning with 4XX slows down your ability to send". So a 429
  // is never resent inside a send; it is handed to the caller's queue.
  it("never resends a 429 in process: it settles for the caller's queue with a suggested delay", async () => {
    seen.length = 0;
    const token = "1a".repeat(32);
    script.set(token, [{ status: 429, reason: "TooManyRequests" }]);
    const apns = client({ retry: { baseDelayMs: 5 } });
    const out = await apns.send([token]);
    expect(out).toEqual([
      { token, ok: false, status: 429, reason: "TooManyRequests", attempts: 1, retryable: true, retryAfterSeconds: APNS_RETRY_AFTER_SECONDS.tooManyRequests },
    ]);
    expect(sendsTo(token)).toBe(1);
    apns.close();
  });

  // Apple: "After 15 minutes, you can retry JSON payloads that receive
  // response status codes that begin with 5XX."
  it("does not resend a 5xx, and suggests Apple's 15 minutes", async () => {
    seen.length = 0;
    const token = "4d".repeat(32);
    script.set(token, [{ status: 503, reason: "ServiceUnavailable" }]);
    const apns = client({ retry: { baseDelayMs: 5 } });
    const out = await apns.send([token]);
    expect(out).toEqual([{ token, ok: false, status: 503, reason: "ServiceUnavailable", attempts: 1, retryable: true, retryAfterSeconds: 900 }]);
    expect(sendsTo(token)).toBe(1);
    apns.close();
  });

  // Apple: "ExpiredProviderToken: The provider token is stale and a new token
  // should be generated." The client drops its cached token on that answer.
  it("resends once, with a new provider token, after 403 ExpiredProviderToken", async () => {
    seen.length = 0;
    const token = "9c".repeat(32);
    script.set(token, [
      { status: 403, reason: "ExpiredProviderToken" },
      { status: 403, reason: "ExpiredProviderToken" },
    ]);
    const apns = client({ retry: { attempts: 5, baseDelayMs: 5 } });
    const out = await apns.send([token]);
    // One resend for this reason, however many attempts are allowed.
    expect(out).toEqual([{ token, ok: false, status: 403, reason: "ExpiredProviderToken", attempts: 2, retryable: true, retryAfterSeconds: APNS_RETRY_AFTER_SECONDS.noAnswer }]);
    const sent = seen.filter((s) => s.path.endsWith(token));
    expect(sent).toHaveLength(2);
    expect(sent[1]!.authorization).not.toBe(sent[0]!.authorization);
    // The next send lands on the fresh token.
    expect((await apns.send([token]))[0]).toMatchObject({ ok: true, attempts: 1 });
    // With retry off it is reported as worth pushing again, and not resent.
    script.set(token, [{ status: 403, reason: "ExpiredProviderToken" }]);
    const once = client({ retry: undefined });
    expect((await once.send([token]))[0]).toMatchObject({ ok: false, status: 403, attempts: 1, retryable: true });
    apns.close();
    once.close();
  });

  // Apple: "Don't retry notification responses with the error code
  // BadDeviceToken, DeviceTokenNotForTopic, Forbidden, ExpiredToken,
  // Unregistered, or PayloadTooLarge."
  it("never resends a 400, a 403 Forbidden or a 410", async () => {
    seen.length = 0;
    const bad = "5e".repeat(32);
    const forbidden = "6f".repeat(32);
    script.set(bad, [{ status: 400, reason: "BadDeviceToken" }]);
    script.set(forbidden, [{ status: 403, reason: "Forbidden" }]);
    const apns = client({ retry: { baseDelayMs: 5 } });
    const out = await apns.send([bad, forbidden, GONE]);
    expect(out.find((o) => o.token === bad)).toEqual({ token: bad, ok: false, status: 400, reason: "BadDeviceToken", attempts: 1, retryable: false });
    expect(out.find((o) => o.token === forbidden)).toMatchObject({ status: 403, attempts: 1, retryable: false });
    expect(out.find((o) => o.token === GONE)).toMatchObject({ status: 410, attempts: 1, retryable: false });
    expect(seen).toHaveLength(3);
    apns.close();
  });

  it("classifies an outcome by what Apple documents for its status", () => {
    expect(apnsRetryAdvice({ token: "t", ok: true, status: 200 })).toBe("never");
    expect(apnsRetryAdvice({ token: "t", ok: false, reason: "stream timeout" })).toBe("now");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 403, reason: "ExpiredProviderToken" })).toBe("now");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 429, reason: "TooManyRequests" })).toBe("later");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 429, reason: "TooManyProviderTokenUpdates" })).toBe("later");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 500, reason: "InternalServerError" })).toBe("later");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 503, reason: "Shutdown" })).toBe("later");
    for (const status of [400, 404, 405, 410, 413]) expect(apnsRetryAdvice({ token: "t", ok: false, status }), String(status)).toBe("never");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 403, reason: "Forbidden" })).toBe("never");
    expect(apnsRetryAdvice({ token: "t", ok: false, status: 403, reason: "BadCertificate" })).toBe("never");
  });

  it("authenticates with the pass certificate over mutual TLS", async () => {
    const tls = makeTlsIdentity();
    let clientCertCn: string | undefined;
    const secure = http2.createSecureServer({ ...tls, requestCert: true, rejectUnauthorized: false });
    secure.on("stream", (stream, headers) => {
      const peer = (stream.session?.socket as import("node:tls").TLSSocket).getPeerCertificate();
      clientCertCn = String(peer.subject?.CN);
      expect(headers["apns-topic"]).toBe(PASS_TYPE);
      expect(headers.authorization).toBeUndefined();
      stream.respond({ ":status": 200 });
      stream.end();
    });
    await new Promise<void>((r) => secure.listen(0, "127.0.0.1", r));
    const port = (secure.address() as AddressInfo).port;
    const apns = createApnsClient({
      certificate: { cert: certs.signerCert, key: certs.signerKey },
      origin: `https://localhost:${port}`,
      connectOptions: { ca: tls.cert },
      passTypeIdentifier: PASS_TYPE,
    });
    const out = await apns.send([PUSH_TOKEN]);
    expect(out[0]).toMatchObject({ ok: true, status: 200 });
    expect(clientCertCn).toBe("Pass Type ID: pass.example.test");
    apns.close();
    secure.close();
  });
});

describe("appleFormatProvider", () => {
  const SECRET = "s".repeat(48);

  function fakeApns(): ApnsClient & { pushed: string[] } {
    const pushed: string[] = [];
    return {
      pushed,
      connects: 0,
      close() {},
      async send(): Promise<PushOutcome[]> {
        return [];
      },
      async pushPassUpdate(serial: string): Promise<PushOutcome[]> {
        pushed.push(serial);
        return [];
      },
    };
  }

  function provider(apns = fakeApns(), extra: Partial<Parameters<typeof appleFormatProvider>[0]> = {}) {
    const p = appleFormatProvider({
      passTypeIdentifier: PASS_TYPE,
      teamIdentifier: TEAM,
      certificates: certs,
      origin: "https://issuer.example",
      linkSecret: SECRET,
      apns,
      ...extra,
    });
    return { p, apns };
  }

  it("refuses a short link secret", () => {
    expect(() =>
      appleFormatProvider({ passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs, origin: "https://x.example", linkSecret: "short" }),
    ).toThrow(/32 bytes/);
  });

  it("serves the acquisition URL as a signed pkpass with the spec media type", async () => {
    const { p } = provider();
    expect(p.format).toBe("apple");
    const url = await p.acquisitionUrl(ctx(OWNER_A));
    expect(url).toMatch(/^https:\/\/issuer\.example\/apple\/passes\/s3r1al\/[0-9a-f]{64}\.pkpass$/);
    // Repeat claim by the same owner: same URL, no rotation.
    expect(await p.acquisitionUrl(ctx(OWNER_A))).toBe(url);
    const res = await p.handle(new Request(url));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(PKPASS_MEDIA_TYPE);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const pass = JSON.parse(unzip(new Uint8Array(await res.arrayBuffer()))["pass.json"]!.toString());
    const record = (await p.store.getPass("s3r1al"))!;
    expect(pass.webServiceURL).toBe("https://issuer.example/apple");
    expect(pass.authenticationToken).toBe(record.authenticationToken);
    // A guessed capability is a 404, like an unknown serial.
    expect((await p.handle(new Request(url.replace(/[0-9a-f]{64}/, "0".repeat(64))))).status).toBe(404);
  });

  it("rotates on transfer: the old URL dies, the old device refreshes into a voided pass", async () => {
    const { p, apns } = provider();
    const oldUrl = await p.acquisitionUrl(ctx(OWNER_A));
    const oldToken = (await p.store.getPass("s3r1al"))!.authenticationToken;
    const newUrl = await p.acquisitionUrl(ctx(OWNER_B));
    expect(newUrl).not.toBe(oldUrl);
    expect(apns.pushed).toEqual(["s3r1al"]);
    expect((await p.handle(new Request(oldUrl))).status).toBe(404);
    expect((await p.handle(new Request(newUrl))).status).toBe(200);

    const refresh = await p.handle(
      new Request(`https://issuer.example/apple/v1/passes/${PASS_TYPE}/s3r1al`, { headers: { authorization: `ApplePass ${oldToken}` } }),
    );
    expect(refresh.status).toBe(200);
    const pass = JSON.parse(unzip(new Uint8Array(await refresh.arrayBuffer()))["pass.json"]!.toString());
    expect(pass.voided).toBe(true);
    expect(pass.authenticationToken).toBe(oldToken);
    expect(pass.barcodes).toBeUndefined();
    expect(pass.storeCard.backFields.map((f: { key: string }) => f.key)).toEqual(["supersededNote"]);
    // The old pass says why: the token changed hands.
    expect(pass.storeCard.primaryFields[0].value).toBe("Transferred");
    expect(pass.storeCard.backFields[0].value).toMatch(/^The token moved to a new owner/);
    expect(JSON.stringify(pass)).not.toContain("issuer.example/a?");
  });

  it("expireSuperseded: a superseded pass also carries a past expirationDate; off by default", async () => {
    const refreshOld = async (p: ReturnType<typeof provider>["p"], oldToken: string) => {
      const res = await p.handle(
        new Request(`https://issuer.example/apple/v1/passes/${PASS_TYPE}/s3r1al`, { headers: { authorization: `ApplePass ${oldToken}` } }),
      );
      expect(res.status).toBe(200);
      return JSON.parse(unzip(new Uint8Array(await res.arrayBuffer()))["pass.json"]!.toString());
    };
    // Default: voided only, as before.
    const plain = provider().p;
    await plain.acquisitionUrl(ctx(OWNER_A));
    const plainToken = (await plain.store.getPass("s3r1al"))!.authenticationToken;
    await plain.acquisitionUrl(ctx(OWNER_B));
    const voidedOnly = await refreshOld(plain, plainToken);
    expect(voidedOnly.voided).toBe(true);
    expect(voidedOnly.expirationDate).toBeUndefined();

    // Opted in: a transfer (retired token) ...
    const { p } = provider(fakeApns(), { expireSuperseded: true });
    const liveUrl = await p.acquisitionUrl(ctx(OWNER_A));
    const live = JSON.parse(unzip(new Uint8Array(await (await p.handle(new Request(liveUrl))).arrayBuffer()))["pass.json"]!.toString());
    // ... never touches a live pass.
    expect(live.voided).toBeUndefined();
    expect(live.expirationDate).toBeUndefined();
    const oldToken = (await p.store.getPass("s3r1al"))!.authenticationToken;
    const newUrl = await p.acquisitionUrl(ctx(OWNER_B));
    const superseded = await refreshOld(p, oldToken);
    expect(superseded.voided).toBe(true);
    expect(Date.parse(superseded.expirationDate)).toBeLessThan(Date.now());
    // The same date on every fetch, so a refresh does not look like a change.
    expect((await refreshOld(p, oldToken)).expirationDate).toBe(superseded.expirationDate);
    // It is the moment of the supersede: later updates for the new holder do not move it.
    await new Promise((r) => setTimeout(r, 1100));
    await p.notifyUpdate!(ctx(OWNER_B, content({ primary: [{ key: "bal", label: "BALANCE", value: "14" }] })));
    expect((await refreshOld(p, oldToken)).expirationDate).toBe(superseded.expirationDate);
    const retiredAt = (await p.store.getPass("s3r1al"))!.retiredAt![0]!;
    expect(Date.parse(superseded.expirationDate)).toBe(Math.floor((retiredAt - SUPERSEDED_EXPIRY_BACKDATE_MS) / 1000) * 1000);

    // An expiry the content already carries wins when it is earlier, and loses when it is later.
    const dated = (expiresAt: Date) =>
      provider(fakeApns(), { expireSuperseded: true, supersede: (c, reason) => ({ ...supersededContent(c, reason), expiresAt }) }).p;
    for (const [expiresAt, keeps] of [
      [new Date("2020-01-01T00:00:00Z"), true],
      [new Date("2099-01-01T00:00:00Z"), false],
    ] as Array<[Date, boolean]>) {
      const q = dated(expiresAt);
      await q.acquisitionUrl(ctx(OWNER_A));
      const before = (await q.store.getPass("s3r1al"))!.authenticationToken;
      await q.acquisitionUrl(ctx(OWNER_B));
      const got = Date.parse((await refreshOld(q, before)).expirationDate);
      if (keeps) expect(got).toBe(expiresAt.getTime());
      else expect(got).toBeLessThan(Date.now());
    }
    // The new holder's pass is live.
    const next = JSON.parse(unzip(new Uint8Array(await (await p.handle(new Request(newUrl))).arrayBuffer()))["pass.json"]!.toString());
    expect(next.expirationDate).toBeUndefined();

    // ... and the issuer's voided serial (content that arrives voided).
    const issuerMode = provider(fakeApns(), { expireSuperseded: true }).p;
    await issuerMode.acquisitionUrl(ctx(OWNER_A));
    const token = (await issuerMode.store.getPass("s3r1al"))!.authenticationToken;
    await issuerMode.notifyUpdate!(ctx(OWNER_A, content({ voided: true, links: [], supersededReason: "reset" })));
    const reset = await refreshOld(issuerMode, token);
    expect(reset.voided).toBe(true);
    expect(Date.parse(reset.expirationDate)).toBeLessThan(Date.now());
  });

  it("rotates on the owner's request and pushes", async () => {
    const { p, apns } = provider();
    const url = await p.acquisitionUrl(ctx(OWNER_A));
    const fresh = await p.rotate("s3r1al");
    expect(fresh).not.toBe(url);
    expect((await p.handle(new Request(url))).status).toBe(404);
    expect(apns.pushed).toEqual(["s3r1al"]);
  });

  it("supersedes the devices before persisting a rotation, so a failing supersede leaves the token unrotated", async () => {
    const inner = new MemoryApplePassStore();
    let down = true;
    const store: ApplePassStore = {
      getPass: (s) => inner.getPass(s),
      putPass: (r) => inner.putPass(r),
      register: (r) => inner.register(r),
      async supersede(t, s) {
        if (down) throw new Error("store down");
        await inner.supersede(t, s);
      },
      unregister: (d, t, s) => inner.unregister(d, t, s),
      serialsForDevice: (d, t) => inner.serialsForDevice(d, t),
      pushTokensForSerial: (t, s) => inner.pushTokensForSerial(t, s),
      removePushToken: (p) => inner.removePushToken(p),
    };
    const { p, apns } = provider(fakeApns(), { store });
    const url = await p.acquisitionUrl(ctx(OWNER_A));
    const token = (await p.store.getPass("s3r1al"))!.authenticationToken;
    // Owner reset and transfer both fail before anything is written: the old
    // token is still current, nothing was pushed, and the devices keep their slots.
    await expect(p.rotate("s3r1al")).rejects.toThrow(/store down/);
    await expect(p.acquisitionUrl(ctx(OWNER_B))).rejects.toThrow(/store down/);
    const unchanged = (await p.store.getPass("s3r1al"))!;
    expect(unchanged.authenticationToken).toBe(token);
    expect(unchanged.owner).toBe(OWNER_A.toLowerCase());
    expect(apns.pushed).toEqual([]);
    expect((await p.handle(new Request(url))).status).toBe(200);
    // Once the store answers, the same calls rotate.
    down = false;
    const fresh = await p.rotate("s3r1al");
    expect(fresh).not.toBe(url);
    expect((await p.store.getPass("s3r1al"))!.authenticationToken).not.toBe(token);
    expect(apns.pushed).toEqual(["s3r1al"]);
  });

  it("notifyUpdate stores the new content, bumps updatedAt and pushes", async () => {
    const { p, apns } = provider();
    await p.acquisitionUrl(ctx(OWNER_A));
    const before = (await p.store.getPass("s3r1al"))!.updatedAt.getTime();
    await new Promise((r) => setTimeout(r, 5));
    await p.notifyUpdate!(ctx(OWNER_A, content({ primary: [{ key: "bal", label: "BALANCE", value: "13" }] })));
    const after = (await p.store.getPass("s3r1al"))!;
    expect(after.updatedAt.getTime()).toBeGreaterThan(before);
    expect(after.content!.primary![0]!.value).toBe("13");
    expect(apns.pushed).toEqual(["s3r1al"]);
  });

  it("notifyUpdate rejects when the push did not land where a later one can, after onPush was told and the content was stored", async () => {
    const reported: Array<PushOutcome[] | Error> = [];
    let answer: () => Promise<PushOutcome[]> = async () => [];
    const apns = { ...fakeApns(), pushPassUpdate: () => answer() };
    const { p } = provider(apns, { onPush: (_serial, outcomes) => reported.push(outcomes) });
    await p.acquisitionUrl(ctx(OWNER_A));
    const update = (value: string) => p.notifyUpdate(ctx(OWNER_A, content({ primary: [{ key: "bal", label: "BALANCE", value }] })));

    // APNs could not be reached at all.
    answer = async () => {
      throw new Error("APNs connect timed out after 5000ms");
    };
    await expect(update("13")).rejects.toThrow(/connect timed out/);
    expect(reported.at(-1)).toBeInstanceOf(Error);
    // A device that fetches still gets the new content.
    expect((await p.store.getPass("s3r1al"))!.content!.primary![0]!.value).toBe("13");

    // One device got no answer: a later push can still reach it.
    answer = async () => [
      { token: "a", ok: true, status: 200 },
      { token: "b", ok: false, reason: "no answer", retryable: true, retryAfterSeconds: 60 },
    ];
    await expect(update("14")).rejects.toThrow(/did not reach 1 of 2 device\(s\): no answer/);
    expect(reported).toHaveLength(2);

    // A refusal for the provider's own configuration, which the client marks
    // as not worth sending again as it stands: the operator puts the key
    // right, and then a later push lands. The caller must not count this one.
    for (const [status, reason] of [
      [403, "InvalidProviderToken"],
      [403, "BadCertificate"],
      [400, "TopicDisallowed"],
      [400, "BadTopic"],
      [413, undefined],
    ] as const) {
      answer = async () => [
        { token: "a", ok: true, status: 200 },
        { token: "b", ok: false, status, ...(reason ? { reason } : {}), retryable: false },
      ];
      await expect(update("15"), `${status} ${reason}`).rejects.toThrow(/did not reach 1 of 2 device\(s\)/);
    }

    // The answers Apple says not to send again speak of one device: nobody is left waiting for that notification.
    expect([...APNS_NOT_SENT_AGAIN].sort()).toEqual(["BadDeviceToken", "DeviceTokenNotForTopic", "ExpiredToken", "Forbidden", "PayloadTooLarge", "Unregistered"]);
    for (const [status, reason] of [
      [410, "Unregistered"],
      [410, "ExpiredToken"],
      [410, undefined],
      [400, "BadDeviceToken"],
      [400, "DeviceTokenNotForTopic"],
      [403, "Forbidden"],
      [413, "PayloadTooLarge"],
    ] as const) {
      answer = async () => [
        { token: "a", ok: true, status: 200 },
        { token: "b", ok: false, status, ...(reason ? { reason } : {}), retryable: false },
      ];
      await expect(update("16"), `${status} ${reason}`).resolves.toBeUndefined();
    }
    // And with nothing registered, or no APNs client at all, there is nobody to tell.
    answer = async () => [];
    await update("17");
    await provider(undefined, { apns: undefined }).p.notifyUpdate(ctx(OWNER_A));
    // Which is what lets a caller take a push that resolved for delivered.
    expect(p.confirmsPush).toBe(true);
  });

  it("a push that fails after a rotation never fails the request that rotated", async () => {
    const apns = {
      ...fakeApns(),
      pushPassUpdate: async (): Promise<PushOutcome[]> => {
        throw new Error("APNs unreachable");
      },
    };
    const { p } = provider(apns);
    await p.acquisitionUrl(ctx(OWNER_A));
    await expect(p.acquisitionUrl(ctx(OWNER_B))).resolves.toMatch(/\.pkpass$/);
    await expect(p.passFile(ctx(OWNER_A))).resolves.toMatchObject({ contentType: PKPASS_MEDIA_TYPE });
    await expect(p.rotate("s3r1al")).resolves.toMatch(/\.pkpass$/);
  });

  it("says what shapes the pass file beside the content", () => {
    const logo = new Uint8Array([1, 2, 3]);
    const { p } = provider(fakeApns(), { images: { logo: { data: logo } }, sharingProhibited: true });
    expect(p.pushInputs!(ctx(OWNER_A))).toEqual({
      passTypeIdentifier: PASS_TYPE,
      teamIdentifier: TEAM,
      webServiceURL: "https://issuer.example/apple",
      sharingProhibited: true,
      images: { logo: { data: logo } },
    });
    expect(provider().p.pushInputs!(ctx(OWNER_A))).toMatchObject({ sharingProhibited: null, images: null });
  });

  it("implements PassFileProvider for the issuer, with no link secret needed", async () => {
    const apns = fakeApns();
    const p = appleFormatProvider({ passTypeIdentifier: PASS_TYPE, teamIdentifier: TEAM, certificates: certs, origin: "https://issuer.example", apns });
    expect(isPassFileProvider(p)).toBe(true);
    const file = await p.passFile(ctx(OWNER_A));
    expect(file.contentType).toBe(PKPASS_MEDIA_TYPE);
    expect(file.filename).toBe("pass.pkpass");
    const pass = JSON.parse(unzip(file.body as Uint8Array)["pass.json"]!.toString());
    expect(pass.authenticationToken).toBe((await p.store.getPass("s3r1al"))!.authenticationToken);
    // A new owner rotates the token and pushes the previous holder's devices.
    const oldToken = pass.authenticationToken;
    await p.passFile(ctx(OWNER_B));
    expect((await p.store.getPass("s3r1al"))!.authenticationToken).not.toBe(oldToken);
    expect(apns.pushed).toEqual(["s3r1al"]);
    await p.notifyUpdate(ctx(OWNER_B));
    expect(apns.pushed).toEqual(["s3r1al", "s3r1al"]);
    // The standalone routes need the secret.
    await expect(p.acquisitionUrl(ctx(OWNER_B))).rejects.toThrow(/linkSecret/);
    expect((await p.handle(new Request("https://issuer.example/apple/passes/s3r1al/" + "0".repeat(64) + ".pkpass"))).status).toBe(404);
  });

  const refreshWith = (p: ReturnType<typeof provider>["p"], token: string) =>
    p.handle(new Request(`https://issuer.example/apple/v1/passes/${PASS_TYPE}/s3r1al`, { headers: { authorization: `ApplePass ${token}` } }));
  const registerWith = (p: ReturnType<typeof provider>["p"], token: string) =>
    p.handle(
      new Request(`https://issuer.example/apple/v1/devices/dev9/registrations/${PASS_TYPE}/s3r1al`, {
        method: "POST",
        headers: { authorization: `ApplePass ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ pushToken: "f".repeat(64) }),
      }),
    );
  const passJsonOf = async (res: Response) => JSON.parse(unzip(new Uint8Array(await res.arrayBuffer()))["pass.json"]!.toString());

  it("a superseded serial (voided, as the issuer sends on owner rotation) cuts off a leaked copy", async () => {
    const { p, apns } = provider();
    const file = await p.passFile(ctx(OWNER_A));
    const leakedToken = JSON.parse(unzip(file.body as Uint8Array)["pass.json"]!.toString()).authenticationToken as string;

    // The issuer minted a new serial and voids this one: same owner, no links.
    await p.notifyUpdate(ctx(OWNER_A, content({ voided: true, links: [] })));
    expect(apns.pushed).toEqual(["s3r1al"]);

    const refresh = await refreshWith(p, leakedToken);
    expect(refresh.status).toBe(200);
    const pass = await passJsonOf(refresh);
    expect(pass.voided).toBe(true);
    expect(pass.barcodes).toBeUndefined();
    expect(JSON.stringify(pass)).not.toContain("https://issuer.example/a?");
    expect(pass.storeCard.backFields[0].value).toMatch(/^A newer pass replaced this one/);
    // The leaked copy can no longer attach devices.
    expect((await registerWith(p, leakedToken)).status).toBe(401);
    // A second voided notify does not rotate again.
    const token2 = (await p.store.getPass("s3r1al"))!.authenticationToken;
    await p.notifyUpdate(ctx(OWNER_A, content({ voided: true, links: [] })));
    expect((await p.store.getPass("s3r1al"))!.authenticationToken).toBe(token2);
  });

  it("rotate(serial, content) cuts off a leaked copy and gives the owner the fresh links", async () => {
    const { p, apns } = provider();
    await p.acquisitionUrl(ctx(OWNER_A));
    const leakedToken = (await p.store.getPass("s3r1al"))!.authenticationToken;
    const fresh = content({ links: [{ key: "act", label: "Do the thing", url: "https://issuer.example/fresh-link" }] });
    const url = await p.rotate("s3r1al", fresh);
    expect(url).toMatch(/\.pkpass$/);
    expect(apns.pushed).toEqual(["s3r1al"]);

    const leaked = await passJsonOf(await refreshWith(p, leakedToken));
    expect(leaked.voided).toBe(true);
    expect(JSON.stringify(leaked)).not.toContain("fresh-link");
    // An owner reset says so, and tells a holder who still owns the token
    // where the current pass comes from.
    expect(leaked.storeCard.primaryFields[0].value).toBe("Links reset");
    expect(leaked.storeCard.backFields[0].value).toContain("The token is not affected");
    expect(leaked.storeCard.backFields[0].value).toContain("add the current pass from Example Org");
    expect((await registerWith(p, leakedToken)).status).toBe(401);

    const owners = await passJsonOf(await p.handle(new Request(url!)));
    expect(JSON.stringify(owners)).toContain("fresh-link");
    expect(owners.voided).toBeUndefined();
  });

  it("an owner rotation frees the device slots a forwarded copy filled", async () => {
    const { p, apns } = provider();
    await p.acquisitionUrl(ctx(OWNER_A));
    const leakedToken = (await p.store.getPass("s3r1al"))!.authenticationToken;
    const reg = (device: string, token: string, pushToken: string) =>
      p.handle(
        new Request(`https://issuer.example/apple/v1/devices/${device}/registrations/${PASS_TYPE}/s3r1al`, {
          method: "POST",
          headers: { authorization: `ApplePass ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ pushToken }),
        }),
      );
    for (let i = 0; i < MAX_REGISTRATIONS_PER_PASS; i++) expect((await reg(`junk${i}`, leakedToken, String(i).padStart(64, "a"))).status).toBe(201);
    expect((await reg("owner", leakedToken, "b".repeat(64))).status).toBe(403);
    const url = await p.rotate("s3r1al");
    expect(apns.pushed).toEqual(["s3r1al"]);
    const fresh = (await p.store.getPass("s3r1al"))!.authenticationToken;
    expect(url).toBeDefined();
    expect((await reg("owner", fresh, "b".repeat(64))).status).toBe(201);
    // The junk devices refresh into the superseded rendering, and stay listed for it.
    expect(await p.store.serialsForDevice("junk0", PASS_TYPE)).toEqual(["s3r1al"]);
  });

  it("a superseded serial carrying the issuer's reason renders that reason", async () => {
    const { p } = provider();
    await p.passFile(ctx(OWNER_A));
    const token = (await p.store.getPass("s3r1al"))!.authenticationToken;
    await p.notifyUpdate(ctx(OWNER_A, content({ voided: true, links: [], supersededReason: "reset" })));
    const pass = await passJsonOf(await refreshWith(p, token));
    expect(pass.voided).toBe(true);
    expect(pass.storeCard.primaryFields[0].value).toBe("Links reset");
  });

  it("each retired token keeps the reason it was retired for", async () => {
    const { p } = provider();
    await p.acquisitionUrl(ctx(OWNER_A));
    const sellersToken = (await p.store.getPass("s3r1al"))!.authenticationToken;
    await p.acquisitionUrl(ctx(OWNER_B));
    const buyersOldToken = (await p.store.getPass("s3r1al"))!.authenticationToken;
    await p.rotate("s3r1al");
    expect((await passJsonOf(await refreshWith(p, sellersToken))).storeCard.primaryFields[0].value).toBe("Transferred");
    expect((await passJsonOf(await refreshWith(p, buyersOldToken))).storeCard.primaryFields[0].value).toBe("Links reset");
  });

  it("a record written before reasons existed renders the generic wording", async () => {
    const { p } = provider();
    await p.acquisitionUrl(ctx(OWNER_A));
    const record = (await p.store.getPass("s3r1al"))!;
    const legacyToken = "l".repeat(64);
    const { retiredReasons: _dropped, ...legacy } = { ...record, retiredAuthenticationTokens: [legacyToken] };
    await p.store.putPass(legacy);
    const pass = await passJsonOf(await refreshWith(p, legacyToken));
    expect(pass.storeCard.primaryFields[0].value).toBe("No longer current");
    expect(pass.storeCard.backFields[0].value).toMatch(/^A newer pass replaced this one/);
    // The next rotation lines the old token up with an unknown reason.
    await p.rotate("s3r1al");
    expect((await p.store.getPass("s3r1al"))!.retiredReasons).toEqual(["reset", null]);
  });

  it("a custom supersede hook receives the reason", async () => {
    const seen: Array<string | undefined> = [];
    const { p } = provider(undefined, {
      supersede: (c, reason) => {
        seen.push(reason);
        return supersededContent(c, reason);
      },
    });
    await p.acquisitionUrl(ctx(OWNER_A));
    const token = (await p.store.getPass("s3r1al"))!.authenticationToken;
    await p.acquisitionUrl(ctx(OWNER_B));
    await refreshWith(p, token);
    expect(seen).toEqual(["transfer"]);
  });

  it("omits the web service on an http origin", async () => {
    const p = appleFormatProvider({
      passTypeIdentifier: PASS_TYPE,
      teamIdentifier: TEAM,
      certificates: certs,
      origin: "http://localhost:3000",
      linkSecret: SECRET,
    });
    expect(p.webServiceURL).toBeUndefined();
    const res = await p.handle(new Request(await p.acquisitionUrl(ctx(OWNER_A))));
    const pass = JSON.parse(unzip(new Uint8Array(await res.arrayBuffer()))["pass.json"]!.toString());
    expect(pass.webServiceURL).toBeUndefined();
    expect(pass.authenticationToken).toBeUndefined();
  });
});
