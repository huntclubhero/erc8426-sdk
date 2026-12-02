import { createHash, randomBytes } from "node:crypto";

import { FORMAT_GOOGLE, type PassContext, type PassFormatProvider, type SupersededReason } from "@erc8426/core";

import { GoogleWalletApiError, type GoogleMessage, type GoogleWalletClient } from "./client.js";
import { suffixForSerial } from "./ids.js";
import {
  classIdFor,
  passConstraintsFor,
  toGoogleClass,
  toGoogleObject,
  type ClassOptions,
  type GoogleObject,
  type GoogleVertical,
  type GoogleViewOptions,
} from "./objects.js";

/// The Google format provider. Every acquisition upserts the object through
///  the REST API and mints a short-lived save link that references it by id,
///  so the link stays short and every later PATCH reaches passes already
///  saved: Google pushes object changes to devices itself.

export interface GoogleObjectRecord {
  /// Suffix of the object currently issued for this serial.
  objectSuffix: string;
  vertical: GoogleVertical;
  /// Owner the object was issued to, lowercased.
  owner: string;
  /// Hash of the last object body Google accepted, to skip no-op PATCHes.
  hash?: string;
  /// True once the object was expired as superseded (voided content).
  superseded?: boolean;
}

export interface GoogleObjectStore {
  get(serial: string): Promise<GoogleObjectRecord | null>;
  put(serial: string, record: GoogleObjectRecord): Promise<void>;
  delete(serial: string): Promise<void>;
}

export class MemoryGoogleObjectStore implements GoogleObjectStore {
  private readonly map = new Map<string, GoogleObjectRecord>();
  async get(serial: string) {
    const r = this.map.get(serial);
    return r ? { ...r } : null;
  }
  async put(serial: string, record: GoogleObjectRecord) {
    this.map.set(serial, { ...record });
  }
  async delete(serial: string) {
    this.map.delete(serial);
  }
}

export interface GoogleFormatProviderOptions {
  client: GoogleWalletClient;
  /// One class per collection (or per event, for event tickets).
  classSuffix: string;
  /// Origins allowed to host the save button; see `saveOrigins`.
  origins: string[];
  store?: GoogleObjectStore;
  language?: string;
  unhostedImages?: "throw" | "omit";
  /// Android view constraints (screenshots, unlock to view, NFC), emitted on
  ///  every object and on the class. Left out, the fields are omitted. See
  ///  the README, "Android view constraints".
  view?: GoogleViewOptions;
  /// Save link lifetime. Defaults to one hour.
  ttlSeconds?: number | null;
  /// Extra class fields, merged over the generated class on first insert.
  classOverrides?: ClassOptions["overrides"];
  redemptionChannel?: ClassOptions["redemptionChannel"];
  /// The one message the card should carry after this update, or null for
  ///  none. The provider REPLACES the object's message list with it (PATCH
  ///  `messages`), so a reminder is cleared the moment the update that
  ///  follows its action returns null: Google keeps at most ten messages
  ///  per object in no guaranteed order, and appending one per update left
  ///  the holder scrolling stale reminders. Card-only text unless the
  ///  message sets `notify: true`, which is what raises an Android
  ///  notification. Each message is given a display end of
  ///  `messageTtlSeconds` from now.
  messageFor?(ctx: PassContext): GoogleMessage | null;
  /// How long a message set by `messageFor` stays on the card when nothing
  ///  replaces it. Default 86400 (a day). A superseded message has no end.
  messageTtlSeconds?: number;
  /// Shown on an object when it is superseded: a fixed message, null for
  ///  none, or a function of why ("transfer" or "reset", undefined when
  ///  unknown). Defaults to `defaultSupersededMessage`, which says why and
  ///  where the holder gets the current pass, as the spec asks.
  supersededMessage?: GoogleMessage | null | ((reason: SupersededReason | undefined) => GoogleMessage | null);
  /// When the REST upsert fails, embed the full object in the save link so
  ///  the button still works. Defaults to true. The fallback link is longer
  ///  and does not receive later PATCHes, so onError should alert.
  fatLinkFallback?: boolean;
  /// Non-fatal failures: a superseded object that could not be expired, a
  ///  REST failure that fell back to a fat link, a message that did not send
  ///  (`notifyUpdate` then also rejects, where a later try could send it).
  onError?(error: Error, where: string): void;
}

export interface GoogleFormatProvider extends PassFormatProvider {
  readonly format: typeof FORMAT_GOOGLE;
  /// `notifyUpdate` rejects when the object did not land, or its message
  ///  did not and a later try can send it.
  readonly confirmsPush: true;
  /// The owner-requested reset, for integrators without the issuer. Every
  ///  saved copy of the serial's current object, a leaked one included, is
  ///  expired and loses its links, and the record is forgotten so the next
  ///  acquisition issues a new object id. (The issuer does this itself: it
  ///  mints a new serial and supersedes the old one, which arrives here as
  ///  voided content and expires the old object the same way.)
  rotate(serial: string): Promise<void>;
  readonly store: GoogleObjectStore;
}

/// The default message on a superseded object, mirroring the Apple
///  provider's `supersededContent` wording for the same reason.
export function defaultSupersededMessage(reason: SupersededReason | undefined): GoogleMessage {
  if (reason === "transfer") {
    return {
      header: "Transferred",
      body: "The token moved to a new owner, so this pass was replaced and no longer shows live links. The new owner adds the current pass from the issuer.",
    };
  }
  if (reason === "reset") {
    return {
      header: "Links reset",
      body: "The owner reset this pass's links, so it was replaced and no longer shows live links. The token is not affected. If you hold it, add the current pass from the issuer.",
    };
  }
  return {
    header: "This pass was replaced",
    body: "A newer pass replaced this one, after the token changed hands or its pass links were reset. This copy no longer shows live links. If you hold the token, add the current pass from the issuer.",
  };
}

const EXPIRE_RETRY_DELAY_MS = 500;

/// Worth one retry: a server-side failure, a rate limit, or no HTTP answer at
///  all (a thrown network error). Anything else is Google's final word.
function isTransient(err: unknown): boolean {
  if (err instanceof GoogleWalletApiError) return err.status >= 500 || err.status === 429;
  return true;
}

/// Whether a failed write is Google's answer to a notifying message past the
///  notification limit. Google documents the limit (three messages that
///  trigger a push notification in a 24 hour period) and names the answer a
///  "QuotaExceededException response"; it does not document the HTTP status
///  or the body, so this matches the documented name, `QuotaExceededException`,
///  exactly as written, in the error body and nothing else. A rate limit or
///  another quota error that does not carry that name is not this.
export function isNotifyQuotaError(err: unknown): boolean {
  return err instanceof GoogleWalletApiError && err.body.includes("QuotaExceededException");
}

function hashOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function googleFormatProvider(opts: GoogleFormatProviderOptions): GoogleFormatProvider {
  const client = opts.client;
  const store = opts.store ?? new MemoryGoogleObjectStore();
  const classId = classIdFor({ issuerId: client.issuerId, classSuffix: opts.classSuffix });
  const report = (err: unknown, where: string) =>
    opts.onError?.(err instanceof Error ? err : new Error(String(err)), where);
  let classReady: Promise<void> | null = null;

  /// Create the class on first use and leave an existing one alone: an
  ///  approved class may be customized in the console, and rewriting it can
  ///  send it back to review.
  function ensureClass(ctx: PassContext): Promise<void> {
    if (!classReady) {
      const cls = toGoogleClass(ctx.content, {
        issuerId: client.issuerId,
        classSuffix: opts.classSuffix,
        language: opts.language,
        unhostedImages: opts.unhostedImages,
        overrides: opts.classOverrides,
        redemptionChannel: opts.redemptionChannel,
        view: opts.view,
      });
      classReady = (async () => {
        const type = `${cls.vertical}Class` as const;
        if (await client.get(type, cls.resource.id)) return;
        const r = await client.request("POST", type, cls.resource);
        if (r.status !== 409 && (r.status < 200 || r.status >= 300)) {
          throw new Error(`creating class ${cls.resource.id} failed: ${r.status} ${r.text.slice(0, 300)}`);
        }
      })();
      classReady.catch(() => {
        classReady = null;
      });
    }
    return classReady;
  }

  /// A fresh random object suffix per owner generation. Object ids are
  ///  random rather than derived from the owner, and a new owner gets a new
  ///  object, because a Google object is shared by everyone who saved it:
  ///  patching one object for the new owner would keep the previous owner's
  ///  saved copy live.
  function newSuffix(serial: string): string {
    return `${suffixForSerial(serial)}.${randomBytes(8).toString("hex")}`;
  }

  function supersededMessageFor(reason: SupersededReason | undefined): GoogleMessage | null {
    const m = opts.supersededMessage;
    if (m === undefined) return defaultSupersededMessage(reason);
    return typeof m === "function" ? m(reason) : m;
  }
  /// The message list of a superseded object: the notice, or nothing.
  const supersededMessages = (reason: SupersededReason | undefined): GoogleMessage[] => {
    const m = supersededMessageFor(reason);
    return m ? [m] : [];
  };
  const messageTtlMs = (opts.messageTtlSeconds ?? 86_400) * 1000;

  async function expire(serial: string, record: GoogleObjectRecord, reason: SupersededReason): Promise<void> {
    const id = `${client.issuerId}.${record.objectSuffix}`;
    const type = `${record.vertical}Object` as const;
    // The constraints ride along, so the expired card keeps them.
    const constraints = passConstraintsFor(opts.view);
    const expired = { state: "EXPIRED", linksModuleData: { uris: [] }, ...(constraints ? { passConstraints: constraints } : {}) };
    try {
      // One retry on a transient failure: the caller forgets this object id once it
      // returns, so an expire that never lands leaves every saved copy ACTIVE. A
      // definite answer (404, 400, 403) is not retried: it would only fail again.
      try {
        await client.patch(type, id, expired);
      } catch (first) {
        if (!isTransient(first)) throw first;
        report(first, `expire superseded object ${id} for ${serial} (retrying)`);
        await new Promise((r) => setTimeout(r, EXPIRE_RETRY_DELAY_MS));
        await client.patch(type, id, expired);
      }
      // The superseded notice replaces whatever reminders the card carried;
      // nothing on a replaced pass should still ask the holder to act.
      await client.setMessages(type, id, supersededMessages(reason));
    } catch (err) {
      report(err, `expire superseded object ${id} for ${serial}`);
    }
  }

  async function sync(ctx: PassContext): Promise<{ object: GoogleObject; record: GoogleObjectRecord; ok: boolean }> {
    const serial = ctx.content.serial;
    const owner = ctx.owner.toLowerCase();
    let record = await store.get(serial);
    if (record && record.owner !== owner) {
      await expire(serial, record, "transfer");
      record = null;
    }
    const object = toGoogleObject(ctx.content, {
      issuerId: client.issuerId,
      classSuffix: opts.classSuffix,
      objectSuffix: record?.objectSuffix ?? newSuffix(serial),
      language: opts.language,
      unhostedImages: opts.unhostedImages,
      view: opts.view,
    });
    // PATCH merges: a field left out keeps its old value on Google's side.
    // So the modules that can carry links or live values are always sent,
    // empty when the content has none, or a superseded object would keep
    // the links it had.
    object.resource.linksModuleData ??= { uris: [] };
    object.resource.textModulesData ??= [];
    // Voided content is a supersede (the issuer voids the old serial when it
    // mints a new one, on transfer or on the owner's rotation). EXPIRED moves
    // every saved copy of this shared object, a leaked one included, out of
    // the active list, and its links are gone with the content's.
    const superseding = Boolean(ctx.content.voided);
    if (superseding) object.resource.state = "EXPIRED";
    const suffix = object.resource.id.slice(client.issuerId.length + 1);
    const hash = hashOf(object.resource);
    const next: GoogleObjectRecord = { objectSuffix: suffix, vertical: object.vertical, owner, hash: record?.hash, superseded: record?.superseded };
    // Record the object id before any network call, so a failed upsert does
    // not mint a different id on the retry.
    if (!record) await store.put(serial, next);
    if (record?.hash === hash) return { object, record: next, ok: true };
    try {
      await ensureClass(ctx);
      await client.upsert(`${object.vertical}Object`, object.resource);
      next.hash = hash;
      const newlySuperseded = superseding && !record?.superseded;
      next.superseded = superseding;
      await store.put(serial, next);
      if (newlySuperseded) {
        try {
          await client.setMessages(`${object.vertical}Object`, object.resource.id, supersededMessages(ctx.content.supersededReason));
        } catch (err) {
          report(err, `superseded message ${object.resource.id}`);
        }
      }
      return { object, record: next, ok: true };
    } catch (err) {
      report(err, `upsert object ${object.resource.id}`);
      return { object, record: next, ok: false };
    }
  }

  return {
    format: FORMAT_GOOGLE,
    confirmsPush: true,
    store,

    async acquisitionUrl(ctx: PassContext): Promise<string> {
      const { object, ok } = await sync(ctx);
      if (ok) {
        return client.saveUrl({
          origins: opts.origins,
          objectIds: [{ vertical: object.vertical, id: object.resource.id, classId }],
          ttlSeconds: opts.ttlSeconds,
        });
      }
      if (opts.fatLinkFallback === false) throw new Error(`Google object ${object.resource.id} could not be stored`);
      const cls = toGoogleClass(ctx.content, {
        issuerId: client.issuerId,
        classSuffix: opts.classSuffix,
        language: opts.language,
        unhostedImages: opts.unhostedImages,
        overrides: opts.classOverrides,
        redemptionChannel: opts.redemptionChannel,
        view: opts.view,
      });
      return client.saveUrl({ origins: opts.origins, classes: [cls], objects: [object], ttlSeconds: opts.ttlSeconds });
    },

    // Rejects when the object did not land, or its message did not and a
    // later try still can (after `onError` was told), so that a caller which
    // remembers what it pushed, as the issuer does, sends the update again
    // and does not count it as made. A message Google refused for good (a
    // 400, say) is reported and not thrown: sending it again changes nothing.
    async notifyUpdate(ctx: PassContext): Promise<void> {
      const { object, ok } = await sync(ctx);
      if (!ok) throw new Error(`Google object ${object.resource.id} could not be updated`);
      // A superseded object already carries its notice (sync set it) and
      // takes no reminders. Otherwise the list becomes exactly what
      // messageFor says now: one message with a display end, or nothing,
      // so a reminder disappears once the action it asked for has landed.
      if (ctx.content.voided || !opts.messageFor) return;
      const msg = opts.messageFor(ctx);
      const type = `${object.vertical}Object` as const;
      const expiresAt = new Date(Date.now() + messageTtlMs);
      try {
        await client.setMessages(type, object.resource.id, msg ? [msg] : [], { expiresAt });
      } catch (err) {
        // Past Google's notification limit the notifying message is refused
        // whole. Google's own advice is to send it as TEXT: the words still
        // reach the card, without the notification, and the caller is told.
        if (!msg?.notify || !isNotifyQuotaError(err)) {
          report(err, `setMessages ${object.resource.id}`);
          if (isTransient(err)) throw err;
          return;
        }
        try {
          await client.setMessages(type, object.resource.id, [{ ...msg, notify: false }], { expiresAt });
        } catch (again) {
          report(err, `notify quota exceeded for ${object.resource.id}: the TEXT write failed too`);
          report(again, `setMessages ${object.resource.id}`);
          if (isTransient(again)) throw again;
          return;
        }
        report(err, `notify quota exceeded for ${object.resource.id}: message sent as TEXT`);
      }
    },

    // What decides the object and its message beside the content: the
    // options the object is built from, and the message `notifyUpdate`
    // would set now. A reminder that depends on the time, or on anything
    // else the content does not show, is then a change like any other.
    pushInputs(ctx: PassContext) {
      return {
        classSuffix: opts.classSuffix,
        language: opts.language ?? null,
        unhostedImages: opts.unhostedImages ?? null,
        view: opts.view ?? null,
        message: (!ctx.content.voided && opts.messageFor?.(ctx)) || null,
      };
    },

    async rotate(serial: string): Promise<void> {
      const record = await store.get(serial);
      if (!record) return;
      await expire(serial, record, "reset");
      await store.delete(serial);
    },
  };
}
