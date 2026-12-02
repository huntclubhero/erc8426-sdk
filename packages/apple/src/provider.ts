import {
  FORMAT_APPLE,
  PKPASS_MEDIA_TYPE,
  type PassContent,
  type PassContext,
  type PassFile,
  type PassFileProvider,
  type PassFormatProvider,
  type SupersededReason,
} from "@erc8426/core";

import type { ApnsClient, PushOutcome } from "./apns.js";
import type { ImageFetchOptions } from "./images.js";
import { buildPkpass, type AppleCertificates } from "./pkpass.js";
import { MemoryApplePassStore, newPassRecord, retiredAtFor, retiredReasonFor, rotatedRecord, type ApplePassRecord, type ApplePassStore } from "./store.js";
import { hmacHex, responseBody, safeEqual } from "./util.js";
import { applePassKitWebService, type BuildPassArgs } from "./webservice.js";

/// The Apple format provider: the issuer's `apple` manifest entry, the
///  download route that serves it, the PassKit web service that keeps it
///  current, and APNs pushes when content changes.

export interface AppleFormatProviderOptions {
  passTypeIdentifier: string;
  teamIdentifier: string;
  certificates: AppleCertificates;
  /// The issuer origin, for example "https://issuer.example". Acquisition
  ///  URLs and the web service live here. The spec asks that pass endpoints
  ///  share an origin with the collection's published web presence.
  origin: string;
  /// Where `handle` is mounted. Defaults to "/apple", outside the issuer's "/wallet-pass" route tree so the two never overlap.
  basePath?: string;
  /// Server-only secret, at least 32 bytes, that standalone download
  ///  capabilities are derived with. Kept out of the store on purpose: a
  ///  read-only dump of the store alone must not yield working download URLs.
  ///  Not needed with @erc8426/issuer, which hosts the file from passFile at
  ///  its own rotating capability URL; required for acquisitionUrl and
  ///  handleDownload.
  linkSecret?: string | Uint8Array;
  store?: ApplePassStore;
  /// Pushes pass updates. Without it passes still refresh on pull.
  apns?: ApnsClient;
  /// Fallback images (collection icon and logo) for content without them.
  images?: PassContent["images"];
  imageFetch?: ImageFetchOptions;
  sharingProhibited?: boolean;
  /// How a superseded pass renders for a device still holding a retired
  ///  token. `reason` is why that token was retired ("transfer" or "reset"),
  ///  undefined when unknown. Defaults to `supersededContent`.
  supersede?(content: PassContent, reason?: SupersededReason): PassContent;
  /// Also give a superseded (voided) pass an `expirationDate` in the past.
  ///  Default false: the pass is marked `voided` only, as before. Apple's
  ///  reference defines `voided` ("the pass is void") and `expirationDate`
  ///  ("the date and time the pass expires") and does not say where Wallet
  ///  shows a pass in either state. One deployment saw a voided pass stay in
  ///  the main stack on at least one phone, and saw it filed with expired
  ///  passes once it also carried a past expiration date; that is an
  ///  observation on real devices, not an Apple guarantee (see
  ///  docs/platforms/apple.md). The date is the moment of the supersede, a
  ///  minute back; an earlier `expiresAt` already on the content is kept.
  expireSuperseded?: boolean;
  /// Called with push outcomes. A push failure never fails `passFile`,
  ///  `acquisitionUrl` or `rotate`. `notifyUpdate` rejects, after this was
  ///  called, when the push did not land where a later one can.
  onPush?(serial: string, outcomes: PushOutcome[] | Error): void;
}

/// The APNs answers that are final for one device. Apple: "Most
///  notifications with the status code 4XX can be retried after you fix the
///  error noted in the reason field. Don't retry notification responses with
///  the error code BadDeviceToken, DeviceTokenNotForTopic, Forbidden,
///  ExpiredToken, Unregistered, or PayloadTooLarge." (Handling notification
///  responses from APNs.) Every other failure is one a later push can get
///  past, some of them only once the operator has put the provider right.
export const APNS_NOT_SENT_AGAIN: ReadonlySet<string> = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Forbidden", "ExpiredToken", "Unregistered", "PayloadTooLarge"]);

/// Implements both delivery shapes. With @erc8426/issuer the issuer calls
///  passFile and hosts the download itself, and only `webService` needs
///  mounting. Standalone, acquisitionUrl returns a capability URL this
///  provider serves through `handle`.
export interface AppleFormatProvider extends PassFormatProvider, PassFileProvider {
  readonly format: typeof FORMAT_APPLE;
  /// The signed .pkpass for this context, after the same owner sync as
  ///  acquisitionUrl (a new owner rotates the token and pushes the previous
  ///  holder their superseded pass).
  passFile(ctx: PassContext): Promise<PassFile>;
  /// Store the content and push the serial's devices. The content is stored
  ///  whatever the push does. Rejects when APNs could not be reached, or
  ///  when a device's notification did not land and a later push can land:
  ///  no answer, a 429 or a 5xx, and every refusal that is put right on the
  ///  provider's side (a provider token APNs does not accept, a certificate,
  ///  a topic). It resolves on the answers Apple says not to send again,
  ///  which speak of one device and not of the provider (see
  ///  `APNS_NOT_SENT_AGAIN`). So a caller that remembers what it pushed
  ///  (`confirmsPush`) does not count a push that did not land, and sends
  ///  it again.
  notifyUpdate(ctx: PassContext): Promise<void>;
  readonly confirmsPush: true;
  /// Routes both the download capability and the PassKit web service.
  handle(request: Request): Promise<Response>;
  /// Only the download route (`<basePath>/passes/<serial>/<capability>.pkpass`).
  handleDownload(request: Request): Promise<Response>;
  /// Only the PassKit web service (`<basePath>/v1/...`).
  webService(request: Request): Promise<Response>;
  /// Rotate a pass's token on the owner's request, for integrators without
  ///  the issuer. Every installed copy, a leaked one included, refreshes into
  ///  the superseded rendering and can no longer register devices, and every
  ///  download URL dies. Pass the re-rendered content (with your freshly
  ///  rotated links) as `content`, or the owner's fresh pass would carry the
  ///  leaked links again. Returns the new download URL when `linkSecret` is
  ///  set. Under an unchanged owner this is the only remedy for a leaked
  ///  link, so the spec makes it mandatory in the capability configuration.
  ///  (The issuer does this itself: it mints a new serial and supersedes the
  ///  old one, which arrives here as voided content.)
  rotate(serial: string, content?: PassContent): Promise<string | undefined>;
  /// The acquisition URL for a stored record.
  downloadUrl(record: ApplePassRecord): string;
  /// The base URL written into passes as `webServiceURL`, when https.
  readonly webServiceURL: string | undefined;
  readonly store: ApplePassStore;
}

/// Default rendering for a superseded pass, served to any device holding a
///  retired token. Keeps the identity of the card (title, art, colors,
///  header) and drops everything live: values, links, barcode, relevance.
///  Values are dropped rather than frozen because the record may now hold a
///  NEW holder's content, which a superseded copy must not keep receiving.
///  The wording says why when the reason is known (the spec asks a superseded
///  pass to say why and how to get the replacement) and, without one, claims
///  only what is true in every case. A disappearing pass reads like a lost
///  token, so the wording points the holder at the current pass.
export function supersededContent(content: PassContent, reason: SupersededReason | undefined = content.supersededReason): PassContent {
  const issuer = content.organizationName;
  const copy =
    reason === "transfer"
      ? {
          status: "Transferred",
          note: `The token moved to a new owner, so this pass was replaced and no longer shows live details or links. The new owner adds the current pass from ${issuer}.`,
        }
      : reason === "reset"
        ? {
            status: "Links reset",
            note: `The owner reset this pass's links, so it was replaced and no longer shows live details or links. The token is not affected. If you hold it, add the current pass from ${issuer}.`,
          }
        : {
            status: "No longer current",
            note: `A newer pass replaced this one, after the token changed hands or its pass links were reset. This copy no longer shows live details or links. If you hold the token, add the current pass from ${issuer}.`,
          };
  return {
    serial: content.serial,
    style: content.style,
    organizationName: content.organizationName,
    description: content.description,
    title: content.title,
    colors: content.colors,
    images: content.images,
    header: content.header,
    primary: [{ key: "supersededStatus", label: "STATUS", value: copy.status }],
    back: [{ key: "supersededNote", label: "This pass was replaced", value: copy.note }],
    voided: true,
    ...(reason ? { supersededReason: reason } : {}),
  };
}

/// Stable fingerprint of content, so an unchanged acquisition does not bump
///  `updatedAt` and trigger needless device refreshes.
function fingerprint(content: PassContent | undefined): string {
  if (!content) return "";
  return JSON.stringify(content, (_k, v: unknown) => (v instanceof Uint8Array ? Buffer.from(v).toString("base64") : v));
}

const DOWNLOAD_CONTEXT = "erc8426-pkpass-download-v1";

/// With `expireSuperseded`, how far before the record's last change a
///  superseded pass's `expirationDate` is set, so it is already past when
///  the device reads it.
export const SUPERSEDED_EXPIRY_BACKDATE_MS = 60_000;

export function appleFormatProvider(opts: AppleFormatProviderOptions): AppleFormatProvider {
  if (opts.linkSecret !== undefined) {
    const secretLength = typeof opts.linkSecret === "string" ? Buffer.byteLength(opts.linkSecret) : opts.linkSecret.byteLength;
    if (secretLength < 32) throw new Error("linkSecret must be at least 32 bytes");
  }
  const origin = new URL(opts.origin).origin;
  const basePath = `/${(opts.basePath ?? "/apple").replace(/^\/+|\/+$/g, "")}`;
  // Apple only calls an https web service; an http origin (local dev) gets
  // passes that install but never update, rather than passes that fail.
  const webServiceURL = origin.startsWith("https://") ? `${origin}${basePath}` : undefined;
  const store = opts.store ?? new MemoryApplePassStore();
  const supersede = opts.supersede ?? supersededContent;
  const secret = opts.linkSecret === undefined ? null : typeof opts.linkSecret === "string" ? opts.linkSecret : Buffer.from(opts.linkSecret);

  /// The download capability is derived from the pass's current random token
  ///  under the server secret, so it rotates for free whenever the token does
  ///  and needs no table of its own.
  function capability(record: ApplePassRecord): string {
    if (!secret) throw new Error("linkSecret is required for standalone download URLs; with @erc8426/issuer use passFile instead");
    return hmacHex(secret, `${DOWNLOAD_CONTEXT}:${record.serial}:${record.authenticationToken}`);
  }

  function downloadUrl(record: ApplePassRecord): string {
    return `${origin}${basePath}/passes/${encodeURIComponent(record.serial)}/${capability(record)}.pkpass`;
  }

  async function build(record: ApplePassRecord, retired: boolean, authenticationToken: string): Promise<Uint8Array> {
    if (!record.content) throw new Error(`no stored content for serial ${record.serial}`);
    // A retired token renders with the reason IT was retired for; the stored
    // content's own reason (the issuer's voided serial) is the fallback.
    let content = retired
      ? supersede(record.content, retiredReasonFor(record, authenticationToken) ?? record.content.supersededReason)
      : record.content;
    // Dated from the moment the presented token was retired, which later
    // updates of the record never move, so every fetch of the superseded
    // pass carries the same date. A record that does not know that moment (a
    // token retired before 0.4.0, or voided content fetched with the current
    // token) falls back to the record's last change. An expiry the content
    // already carries is kept when it is the earlier of the two.
    if (opts.expireSuperseded && content.voided) {
      const since = retiredAtFor(record, authenticationToken) ?? record.updatedAt.getTime();
      const expiry = new Date(since - SUPERSEDED_EXPIRY_BACKDATE_MS);
      if (!content.expiresAt || content.expiresAt.getTime() > expiry.getTime()) content = { ...content, expiresAt: expiry };
    }
    return buildPkpass(content, {
      passTypeIdentifier: opts.passTypeIdentifier,
      teamIdentifier: opts.teamIdentifier,
      certificates: opts.certificates,
      ...(webServiceURL ? { webServiceURL, authenticationToken } : {}),
      images: opts.images,
      imageFetch: opts.imageFetch,
      sharingProhibited: opts.sharingProhibited,
    });
  }

  /// Push the serial's registered devices and hand the outcomes to `onPush`.
  ///  Never throws. Returns the error when the push did not land where a
  ///  later one can: APNs could not be reached, or a device's notification
  ///  was not taken for a reason that is not about that one device (no
  ///  answer, a 429, a 5xx, and every refusal the operator can put right,
  ///  such as a provider token APNs does not accept). An answer Apple says
  ///  not to send again is not one: nobody is left waiting for that
  ///  notification.
  async function push(serial: string): Promise<Error | undefined> {
    if (!opts.apns) return undefined;
    try {
      const outcomes = await opts.apns.pushPassUpdate(serial);
      opts.onPush?.(serial, outcomes);
      const missed = outcomes.filter((o) => !o.ok && o.status !== 410 && !(o.reason !== undefined && APNS_NOT_SENT_AGAIN.has(o.reason)));
      if (missed.length === 0) return undefined;
      return new Error(`APNs push for serial ${serial} did not reach ${missed.length} of ${outcomes.length} device(s): ${missed[0]!.reason ?? missed[0]!.status ?? "no answer"}`);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      opts.onPush?.(serial, error);
      return error;
    }
  }

  /// Bring the stored record in line with the context. A different owner is
  ///  a transfer: the token rotates, so the previous holder's download URL
  ///  dies and their installed pass refreshes into the superseded rendering.
  ///  Content turning voided is a supersede (the issuer voids the old serial
  ///  when it mints a new one, on transfer or on the owner's rotation): the
  ///  token is retired the same way, so every copy of the old serial, a
  ///  leaked one included, can refresh into the voided card but can no
  ///  longer register a device or fetch anything live.
  async function sync(ctx: PassContext, forceTouch: boolean): Promise<{ record: ApplePassRecord; rotated: boolean }> {
    const serial = ctx.content.serial;
    const owner = ctx.owner.toLowerCase();
    let record = await store.getPass(serial);
    let rotated = false;
    if (!record) {
      record = newPassRecord(serial, owner);
    } else if (record.owner && record.owner !== owner) {
      record = rotatedRecord(record, owner, "transfer");
      rotated = true;
    } else if (!record.owner) {
      record = { ...record, owner };
    }
    if (!rotated && ctx.content.voided && record.content && !record.content.voided) {
      record = rotatedRecord(record, undefined, ctx.content.supersededReason);
      rotated = true;
    }
    if (forceTouch || rotated || fingerprint(record.content) !== fingerprint(ctx.content)) {
      record = { ...record, content: ctx.content, updatedAt: new Date() };
    }
    // The devices of the superseded pass stay registered (they refresh into the
    // superseded rendering on the push that follows) but stop holding the slots.
    // Supersede BEFORE persisting the rotation: if it throws, nothing is
    // rotated yet and the next sync retries both; the other way round a
    // failed supersede left the old devices holding the slots forever.
    if (rotated) await store.supersede(opts.passTypeIdentifier, serial);
    await store.putPass(record);
    return { record, rotated };
  }

  const webService = applePassKitWebService({
    store,
    passTypeIdentifier: opts.passTypeIdentifier,
    basePath,
    buildPass: (args: BuildPassArgs) => build(args.record, args.retired, args.authenticationToken),
  });

  async function handleDownload(request: Request): Promise<Response> {
    // Issuer mode hosts downloads elsewhere; without a secret there is no
    // standalone route to serve.
    if (!secret) return new Response(null, { status: 404 });
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") return new Response(null, { status: 405 });
    const path = new URL(request.url).pathname;
    const prefix = `${basePath}/passes/`;
    if (!path.startsWith(prefix)) return new Response(null, { status: 404 });
    const m = /^([^/]+)\/([0-9a-f]{64})\.pkpass$/.exec(path.slice(prefix.length));
    if (!m) return new Response(null, { status: 404 });
    const serial = decodeURIComponent(m[1]!);
    const record = await store.getPass(serial);
    // Unknown serial and wrong capability are indistinguishable by design.
    if (!record || !record.content || !safeEqual(capability(record), m[2]!)) {
      return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
    }
    const headers = {
      "Content-Type": PKPASS_MEDIA_TYPE,
      "Content-Disposition": `attachment; filename="pass.pkpass"`,
      "Last-Modified": record.updatedAt.toUTCString(),
      "Cache-Control": "no-store",
    };
    if (method === "HEAD") return new Response(null, { status: 200, headers });
    const bytes = await build(record, false, record.authenticationToken);
    return new Response(responseBody(bytes), { status: 200, headers });
  }

  return {
    format: FORMAT_APPLE,
    confirmsPush: true,
    store,
    webServiceURL,
    downloadUrl,
    webService,
    handleDownload,

    async handle(request: Request): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (path.startsWith(`${basePath}/v1/`)) return webService(request);
      if (path.startsWith(`${basePath}/passes/`)) return handleDownload(request);
      return new Response(null, { status: 404 });
    },

    async passFile(ctx: PassContext): Promise<PassFile> {
      const { record, rotated } = await sync(ctx, false);
      if (rotated) await push(record.serial);
      const body = await build(record, false, record.authenticationToken);
      return { body, contentType: PKPASS_MEDIA_TYPE, filename: "pass.pkpass" };
    },

    async acquisitionUrl(ctx: PassContext): Promise<string> {
      const { record, rotated } = await sync(ctx, false);
      if (rotated) await push(record.serial);
      return downloadUrl(record);
    },

    // The record holds the new content either way, so a device that fetches
    // gets it. The rejection is for the caller that keeps track of what it
    // pushed (the issuer does not push unchanged content): a notification
    // that did not land must not be remembered as one that did, and is sent
    // again.
    async notifyUpdate(ctx: PassContext): Promise<void> {
      await sync(ctx, true);
      const missed = await push(ctx.content.serial);
      if (missed) throw missed;
    },

    // What shapes the pass file beside the content: a change here is a
    // change in what an installed pass would be given.
    pushInputs() {
      return {
        passTypeIdentifier: opts.passTypeIdentifier,
        teamIdentifier: opts.teamIdentifier,
        webServiceURL: webServiceURL ?? null,
        sharingProhibited: opts.sharingProhibited ?? null,
        images: opts.images ?? null,
      };
    },

    async rotate(serial: string, content?: PassContent): Promise<string | undefined> {
      const record = await store.getPass(serial);
      if (!record) throw new Error(`unknown serial ${serial}`);
      const next = { ...rotatedRecord(record, undefined, "reset"), ...(content ? { content } : {}) };
      // Supersede first, for the same reason as in sync(): a failure must not
      // leave a persisted rotation with the old devices still holding the slots.
      await store.supersede(opts.passTypeIdentifier, serial);
      await store.putPass(next);
      await push(serial);
      return secret ? downloadUrl(next) : undefined;
    },
  };
}
