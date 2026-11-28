import { getAddress, isAddress, isAddressEqual, zeroAddress, type Address } from "viem";
import {
  ACQUIRE_ACTION,
  ROTATE_ACTION,
  buildChallenge,
  createManifest,
  generateNonce,
  normalizeTokenId,
  parsePassIssuer,
  tokenRef,
  isPassFileProvider,
  type PassContent,
  type PassContext,
  type PassDeliveryProvider,
  type PassFormatProvider,
  type PassIssuerIdentity,
  type PassManifest,
  type SupersededReason,
  type TokenRef,
} from "@erc8426/core";

import { authorize as runFloor, type AuthorizeInput, type AuthorizeResult } from "./authorize.js";
import { LinkKeyring, ephemeralLinkSecret, isLinkTokenShape, linkDigest, newLinkSeed, newSerial } from "./capability.js";
import { publicClientChainReader, type ChainReader, type ReadBlockTag, type ReadContractClient } from "./chain.js";
import { IssuerConfigError, isKnownMainnet, resolveConfig, resolveEnvironment, type IssuerConfig, type ResolvedIssuerConfig } from "./config.js";
import { checkEntitlement, minimumBalance, ownerOnly, type EntitlementPolicy, type EntitlementResult } from "./entitlement.js";
import { IssuerError } from "./errors.js";
import { createRouter } from "./http.js";
import { sha256Hex } from "./repeat.js";
import { eoaSignatureVerifier, publicClientSignatureVerifier, type SignatureVerifier, type VerifyMessageClient } from "./signature.js";
import { memoryStores, passKeyFor, passRecordKey, type IssuerStores, type LinkBinding, type PassRecord } from "./stores.js";

/// Providers are core's delivery seam: a `PassFormatProvider` returns an
///  acquisition URL; a `PassFileProvider` returns the file, which the issuer
///  serves at a capability URL it mints, binds to one token and format, and
///  rotates with every other link. `IssuerProvider` and `isFileProvider` are
///  kept as aliases of the core names.
export type IssuerProvider = PassDeliveryProvider;
export const isFileProvider = isPassFileProvider;

/// What `render` is called with.
export interface RenderContext {
  token: TokenRef;
  /// The account the pass is issued to.
  owner: Address;
  /// The pass serial the issuer owns. Whatever `serial` render returns is
  ///  replaced with this one.
  serial: string;
  /// Capability action links keyed by action name, ready to place on the
  ///  back of the pass. Empty unless the capability configuration is on.
  links: Record<string, string>;
  /// For each link in `links` whose action has a `subject`: the subject
  ///  that link is bound to, from the issuer's record. It can differ from
  ///  what `subject` would answer inside this render (a link stays with its
  ///  subject until that subject has closed), so a pass that names what a
  ///  link is for should name this.
  linkSubjects: Record<string, string>;
  /// True when rendering the previous holder's pass to mark it superseded
  ///  after a transfer or a reset. The issuer sets `voided` and drops links
  ///  on the result regardless; use the flag to change wording.
  superseded: boolean;
  /// Why, when `superseded`: "transfer" (the token changed hands) or
  ///  "reset" (the owner rotated the pass links). The old pass should say
  ///  which, and on a reset tell the holder to add the current pass.
  supersededReason?: SupersededReason;
  /// ERC-1155 binding, `lostEntitlement: "dark"` only: the account is below
  ///  the minimum holding and this pass is being told so. The card is the
  ///  same one and comes back when the holding returns, so it should say
  ///  that it is dark and why, and not present itself as usable.
  dark?: boolean;
  /// Unix seconds of the last content change.
  updatedAt: number;
}

/// What a holdings check did (ERC-1155 binding).
export interface HoldingsSummary {
  /// Issued accounts whose entitlement was read.
  checked: number;
  /// Accounts found below the minimum whose pass was retired.
  retired: Address[];
  /// Accounts found below the minimum whose pass went dark.
  dark: Address[];
  /// Accounts with a dark pass found holding again: the pass came back.
  revived: Address[];
  /// "dark" mode with a transfer's block: accounts that hold now but did
  ///  not at that block. The card stays; its acquisition URLs were replaced.
  urlsRetired: Address[];
  /// Accounts whose pass had no block a read was taken at (issued by an
  ///  earlier version) and was dated by this check: found holding, and read
  ///  as holding once more at a named head. Such a pass that is not listed
  ///  here and not retired or dark is still undated; the next check tries
  ///  again.
  dated: Address[];
}

export interface IssuerErrorContext {
  operation: string;
  tokenId?: string;
}

export interface CreateIssuerOptions extends IssuerConfig {
  /// One provider per manifest format, for example `apple` and `google`.
  providers: IssuerProvider[];
  /// Describe the pass for a token and holder. Called when a manifest is
  ///  built, a pass file is served, and an update is pushed.
  render(ctx: RenderContext): PassContent | Promise<PassContent>;
  /// What a burned token's installed pass is pushed as. `render` is never
  ///  called for a token that no longer exists (it would read a dead token),
  ///  so this gets only what the issuer knows. The issuer sets `voided` and
  ///  drops links regardless. Default: a card titled "No longer exists".
  renderBurned?(ctx: { token: TokenRef; serial: string; owner: Address }): PassContent | Promise<PassContent>;
  /// A viem PublicClient. Supplies the fresh-read chain reader and the
  ///  ERC-1271 / ERC-6492 capable signature verifier unless those are given.
  publicClient?: ReadContractClient & VerifyMessageClient;
  /// Block the fresh reads are taken against (see ReadBlockTag). Default "latest".
  blockTag?: ReadBlockTag;
  chain?: ChainReader;
  /// Default: the publicClient verifier, else the offline EOA-only verifier.
  verifier?: SignatureVerifier;
  /// Default `ownerOnly()`.
  entitlement?: EntitlementPolicy;
  /// The manifest's OPTIONAL `issuer` member: who signs the passes of each
  ///  format (`apple`: `teamIdentifier` and `passTypeIdentifier`; `google`:
  ///  `issuerId`). Sent in every manifest when set. REQUIRED when the
  ///  contract implements the issuer identity commitment
  ///  (`IERC721WalletPassIssuer`, ERC-165 id 0x470be7e9), and then it MUST
  ///  equal, member for member, the object `passIssuer()` returns: the
  ///  issuer does not read the contract, so keeping the two equal is the
  ///  integrator's job (`@erc8426/conformance` checks it).
  manifestIssuer?: PassIssuerIdentity;
  /// Nonce, pass record and link stores. Any store left out falls back to
  ///  the in-memory one, which serves one process and forgets everything on
  ///  restart. With NODE_ENV=production the fallback is refused at startup
  ///  (IssuerConfigError): pass `kvStores(kv, { chainId, contract })` for a shared store, or an
  ///  explicit `memoryStores()` for a deployment that really runs one
  ///  instance. Outside production the fallback logs one warning through
  ///  `onWarning` (default console.warn).
  stores?: Partial<IssuerStores>;
  /// Where a startup warning goes (an in-memory store fallback outside
  ///  production). Default console.warn.
  onWarning?(message: string): void;
  /// Clock, epoch milliseconds. Default Date.now.
  now?: () => number;
  /// Failures that must not fail the request that triggered them (a push
  ///  that did not land, a render for a superseded pass). Default logs to
  ///  console.error.
  onError?(error: unknown, context: IssuerErrorContext): void;
}

export interface IssuedChallenge {
  /// The ERC-4361 message to sign.
  message: string;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
}

export interface PassUpdateSummary {
  /// Tokens whose record was found and whose `updatedAt` was bumped.
  updated: number;
  /// Tokens the fresh read found burned: their passes were voided and their
  ///  links retired, and render was not called.
  burned: string[];
  /// Tokens the fresh read found held by someone the pass was not issued
  ///  to: an unobserved transfer, rotated here as onTransfer would. Under
  ///  the ERC-1155 binding: "id:account" for each account found below the
  ///  minimum, whose pass was retired or went dark.
  rotated: string[];
}

export interface Issuer {
  readonly config: ResolvedIssuerConfig;
  readonly stores: IssuerStores;
  readonly chain: ChainReader;
  /// The WHATWG fetch handler for the whole surface under basePath. Answers
  ///  404 for paths outside it.
  handler(request: Request): Promise<Response>;
  /// Like `handler`, but null for a path outside basePath, so middleware can
  ///  fall through.
  route(request: Request): Promise<Response | null>;
  /// The URI the contract's `passURI(tokenId)` should return.
  passUri(tokenId: string | number | bigint): string;
  /// The challenge endpoint URI for a token (and action, default acquire).
  challengeUri(tokenId: string | number | bigint, action?: string): string;
  /// Issue a fresh challenge. Throws IssuerError for an invalid token id,
  ///  account or action.
  issueChallenge(input: { tokenId: string | number | bigint; account: string; action?: string }): Promise<IssuedChallenge>;
  /// Run the two-check floor for a signed proof. Spends the nonce.
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
  /// Rotate every link for a token (owner request): a new serial, fresh
  ///  links, and the old serial pushed as superseded so leaked copies go
  ///  dead. The holder of record is unchanged; they re-add the pass through
  ///  the manifest. The caller is responsible for having authorized the
  ///  request; the HTTP rotate route does so with a signed rotate proof.
  ///  ERC-1155 binding: there is no single owner, so `account` names whose
  ///  pass is rotated and no other holder's pass is touched. Left out, every
  ///  issued pass of the id is rotated, which only the issuer itself may
  ///  decide: no holder's request reaches that.
  rotate(tokenId: string | number | bigint, account?: string): Promise<void>;
  /// A transfer was observed (watcher, indexer webhook). Rotates the token's
  ///  links and marks the previous holder's pass superseded. A transfer to
  ///  the zero address is a burn: the holder's passes are voided (without
  ///  calling render) and every link is retired. Idempotent enough for
  ///  at-least-once delivery. Returns whether it rotated.
  ///  ERC-1155 binding: a transfer is a hint, not a verdict. It runs
  ///  `checkHoldings` for the two accounts it names, so selling one of three
  ///  at a minimum of 1 changes nothing. Pass the log's `blockNumber` to
  ///  also catch a balance that left and came back before the check ran.
  onTransfer(tokenId: string | number | bigint, from: string, to: string, blockNumber?: bigint): Promise<boolean>;
  /// ERC-1155 binding only. Read, fresh, the entitlement of the accounts
  ///  this issuer issued a pass of `tokenId` to (all of them, or only those
  ///  in `accounts`), and act on what the read says: an account below the
  ///  minimum has its pass retired or made dark (`lostEntitlement`), an
  ///  account with a dark pass that holds again gets it back. This read is
  ///  the truth and the transfer events are a hint, so calling it on a
  ///  timer needs no index of the chain's transfers and survives a missed
  ///  event. An account that newly reaches the minimum needs nothing here:
  ///  its own first claim serves it.
  ///
  ///  With `blockNumber` (the block of a transfer log, and only together
  ///  with that transfer's `accounts`), an account that holds now but was
  ///  below the minimum at that block is treated as having lost the pass:
  ///  retired under "retire", its acquisition URLs replaced under "dark". A
  ///  pass issued after that block is left alone when the chain reader can
  ///  tell the block (`ChainReader.blockNumber`), so a log delivered late
  ///  does not retire a pass claimed since. The read needs the node to
  ///  still have that block's state; when it does not, nothing changes and
  ///  read_failed is thrown, so this second read is best effort.
  ///
  ///  A read that could not be taken throws IssuerError read_failed after
  ///  the other accounts are processed, and changes nothing for its account.
  checkHoldings(tokenId: string | number | bigint, options?: { accounts?: string[]; blockNumber?: bigint }): Promise<HoldingsSummary>;
  /// PassUpdate (one id) or BatchPassUpdate (inclusive range): bump
  ///  `updatedAt`, take a fresh ownerOf read for every issued pass, and push
  ///  fresh content through every provider. A token read as burned (a burn
  ///  emits PassUpdate) is voided instead of rendered; one held by someone
  ///  the pass was not issued to is rotated as an observed transfer. A read
  ///  that could not be taken throws IssuerError read_failed after the rest
  ///  of the range is processed.
  ///
  ///  The render and the push are kept within the rate per pass
  ///  (`updateRate`): a pass rendered less than the interval ago is
  ///  rendered again when the interval ends and not now, and content the
  ///  pass was already pushed is not pushed again. A pass that is put off
  ///  is marked in its record (`PassRecord.owedSince`) before this returns,
  ///  so its update does not depend on this process. The fresh read is
  ///  taken for every signal all the same, so a burn or an unobserved
  ///  transfer is acted on at once.
  onPassUpdate(fromTokenId: string | number | bigint, toTokenId?: string | number | bigint): Promise<PassUpdateSummary>;
  /// The sweep. Make every update that is owed and whose pass's interval
  ///  has ended, on this store, whichever process put it off: a function
  ///  that was stopped, an instance that was restarted. Call it from a cron
  ///  on a host with no long-running process, and once at start (or from a
  ///  timer) on one that has: there this process's own timers make the
  ///  updates it puts off, and the sweep makes the ones left by a process
  ///  before it. One pass at a time, each with its fresh read first, and
  ///  never before its interval has ended, so calling it often costs one
  ///  read of the owed list. Needs `PassStore.owed` (IssuerConfigError
  ///  without it). Resolves to `{ made: 0, left: 0 }` with the rate off.
  sendOwed(): Promise<OwedSummary>;
  /// Resolves when this process has no timer left for an owed update: each
  ///  has been made, or was found made already, or could not be made (which
  ///  goes to `onError`, and the pass stays owed in its record). The wait
  ///  is at most one interval and the limit of a render and a push. A
  ///  timer does not keep a process alive; awaiting this does. For a script
  ///  that should not exit with an update still to make, and for a
  ///  serverless function that wants the update out before it stops and
  ///  not at the next sweep (`after(() => issuer.updatesSettled())`).
  updatesSettled(): Promise<void>;
  /// The token's current capability action links, keyed by action. Empty
  ///  when the token has no record yet or the capability configuration is off.
  ///  ERC-1155 binding: `account` names whose pass.
  capabilityLinksFor(tokenId: string | number | bigint, account?: string): Promise<Record<string, string>>;
}

/// Everything the HTTP layer needs from the engine. Internal.
export interface IssuerInternals {
  config: ResolvedIssuerConfig;
  stores: IssuerStores;
  providers: IssuerProvider[];
  now: () => number;
  onError(error: unknown, context: IssuerErrorContext): void;
  token(tokenId: string): TokenRef;
  challengeUri(tokenId: string, action?: string): string;
  linkUrl(linkToken: string): string;
  issueChallenge: Issuer["issueChallenge"];
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
  entitled(tokenId: string, account: Address, action: string): Promise<EntitlementResult>;
  ownerOf(tokenId: string): Promise<Address | null>;
  /// The owner read at a head the node has just named, with that block, for
  ///  the public manifest: the block dates the pass. No block when the
  ///  reader cannot name one (the read is then taken at its tag).
  ownerAtHead(tokenId: string): Promise<{ owner: Address | null; block?: bigint }>;
  /// `block`: the block the claim was admitted at, which dates the pass.
  ///  Absent when the reader cannot name a block.
  recordIssuance(tokenId: string, account: Address, block?: bigint): Promise<PassRecord>;
  /// `account` (the prover) selects the record under the ERC-1155 binding
  ///  and is ignored for ERC-721.
  rotateOnRequest(tokenId: string, account?: Address): Promise<PassRecord>;
  /// The account passes were last issued to, or null.
  holderOf(tokenId: string, account?: Address): Promise<Address | null>;
  buildManifest(record: PassRecord, owner: Address): Promise<PassManifest>;
  /// Render the pass for a request that hands the content out (a pass
  ///  file). What a live render hands out is compared with what the pass
  ///  was last pushed (see renderForRequest).
  renderContent(record: PassRecord, owner: Address, superseded: SupersededReason | false): Promise<PassContent>;
  resolveLink(linkToken: string, kind: LinkBinding["kind"]): Promise<{ binding: LinkBinding; record: PassRecord } | null>;
  /// For a resolved action link whose action has a `subject`: whether the
  ///  subject the link was minted for is still the open one. "ended" also
  ///  ends the link in the record (and mints the next one, if a subject is
  ///  open). "unknown" when the subject could not be told.
  ///  The subject is asked once.
  linkSubject(record: PassRecord, action: string): Promise<{ state: "current"; subject: string } | { state: "ended" | "unknown" }>;
  onPassUpdate: Issuer["onPassUpdate"];
  /// What an action's `notifyUpdate` runs. ERC-721: the token's pass update.
  ///  ERC-1155: the acting account's pass only, never every holder's.
  notifyAction(tokenId: string, account: Address): Promise<void>;
  /// A fresh read on a request (a link, a download, or a verified proof)
  ///  found the record's account not entitled: the issuer has observed the
  ///  loss, and acts on it now if a read at a named block bears it out (see
  ///  loseIfVerified). ERC-1155: the pass is retired or taken dark, as a
  ///  holdings check would. ERC-721: the pass is retired as on an observed
  ///  transfer (a sale no watcher has reported, the end of a rental, a
  ///  revoked delegation of the holder of record), or voided when the token
  ///  no longer exists. Never throws.
  lost(record: PassRecord): Promise<void>;
  /// ERC-1155: after a pass was rendered and handed to a provider for a
  ///  request, whether the record is still the live pass that was rendered.
  ///  False when it went dark or was retired while the request ran; if it
  ///  went dark, the dark content is pushed again first. ERC-721: true.
  settled(record: PassRecord): Promise<boolean>;
}

type RotationReason = "transfer" | "claim" | "owner_request";

/// One try at an update that was put off (the timer, or the sweep).
///  `waiting` is set where the try found it was not the pass's turn.
interface OwedTry {
  waiting?: true;
}

/// What `Issuer.sendOwed` did.
export interface OwedSummary {
  /// Passes whose owed update was made, or that turned out to need none
  ///  (retired, superseded or taken dark since).
  made: number;
  /// Passes still owed an update after this run: their interval has not
  ///  ended yet, or the read or the render failed again.
  left: number;
}

/// What two updates of a pass are compared by: SHA-256 of the value as
///  JSON, with every `Uint8Array` in it (image bytes) replaced by its own
///  SHA-256. The bytes are hashed, never written out as text. An image
///  given as a URL is compared by its URL.
async function digestOf(value: unknown): Promise<string> {
  const blobs: Uint8Array[] = [];
  // `this[key]` and not the value handed in: a Node Buffer has a toJSON,
  // which would have turned it into an array of numbers by now.
  const json = JSON.stringify(value, function (this: Record<string, unknown>, key: string, handed: unknown) {
    const raw = this[key];
    return raw instanceof Uint8Array ? { "\u0000bytes": blobs.push(raw) - 1 } : handed;
  });
  const hex = (digest: ArrayBuffer) => Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  const digests = await Promise.all(blobs.map(async (blob) => hex(await crypto.subtle.digest("SHA-256", blob as Uint8Array<ArrayBuffer>))));
  return sha256Hex(`${json}\n${digests.join("\n")}`);
}

/// True under NODE_ENV=production and nothing else. Guarded so the issuer
///  still runs where there is no `process` (Workers, Deno without Node
///  compatibility).
/// @deprecated NODE_ENV is only the fallback; the issuer's own answer is
///  `issuer.config.environment` (the explicit `environment` option, else
///  NODE_ENV, else "unknown"), or `resolveEnvironment(explicit)` before an
///  issuer exists. Nothing in the issuer reads this function any more.
export function isProductionEnv(): boolean {
  return resolveEnvironment(undefined) === "production";
}

/// Fill in any store the options leave out with the in-memory one, refusing
///  to in production: a nonce spent on one instance would still be live on
///  another, and every pass record and link would vanish on restart, so a
///  deployment that reaches production without naming its stores almost
///  certainly did not mean to. An explicit `stores: memoryStores()` passes,
///  since every store is then named. Production is `config.environment`
///  (explicit option first, NODE_ENV as the fallback); when neither says and
///  the chain is a known mainnet, one warning says the guard is undecided.
/// The keyring links are derived with. A configured secret is used as is;
///  without one, production refuses (a store read would otherwise be the
///  only thing standing between a dump and every live link, and an
///  ephemeral secret would kill every link on restart) and anything else
///  gets a random secret and one warning.
function resolveLinkKeyring(options: CreateIssuerOptions, config: ResolvedIssuerConfig): LinkKeyring {
  if (config.linkSecret) return new LinkKeyring(config.linkSecret);
  if (config.environment === "production") {
    throw new IssuerConfigError(
      `${options.environment === "production" ? 'environment is "production"' : "NODE_ENV is production"} but no linkSecret was configured: capability and download links are derived from it, so a store read alone yields no link and every instance renders the same links. Set linkSecret to at least 32 bytes ("openssl rand -base64 32"), the same on every instance.`,
    );
  }
  const warn = options.onWarning ?? ((message: string) => console.warn(message));
  warn(
    "[erc8426/issuer] no linkSecret configured: using a random one for this process, so every capability and download link stops resolving when it restarts. Production refuses this; set linkSecret to at least 32 bytes, the same on every instance.",
  );
  return new LinkKeyring(ephemeralLinkSecret());
}

function resolveStores(options: CreateIssuerOptions, config: ResolvedIssuerConfig, now: () => number): IssuerStores {
  const warn = options.onWarning ?? ((message: string) => console.warn(message));
  if (config.environment === "unknown" && isKnownMainnet(config.chainId)) {
    warn(
      `[erc8426/issuer] production mode is undetermined: chain ${config.chainId} is a mainnet but neither the environment option nor NODE_ENV is set, so the production guards (the in-memory store refusal) cannot tell this is real. Set environment: "production" (or "development") in createIssuer.`,
    );
  } else if (options.environment === "development" && isKnownMainnet(config.chainId)) {
    // The explicit option only: a NODE_ENV-derived development (a test
    // runner against a mainnet fork) is covered by the undetermined case
    // above when NODE_ENV is unset, and is not worth a warning when set.
    warn(
      `[erc8426/issuer] environment is "development" but chain ${config.chainId} is a mainnet: the production guards (the in-memory store refusal, the linkSecret requirement) are off for an issuer that serves real tokens. If this is the real deployment, set environment: "production".`,
    );
  }
  const given = options.stores ?? {};
  const missing = (["nonces", "passes", "links"] as const).filter((k) => !given[k]);
  if (missing.length === 0) return { nonces: given.nonces!, passes: given.passes!, links: given.links! };
  const names = missing.join(", ");
  if (config.environment === "production") {
    const how = options.environment === "production" ? 'environment is "production"' : "NODE_ENV is production";
    throw new IssuerConfigError(
      `${how} but no ${names} store${missing.length > 1 ? "s were" : " was"} configured: the in-memory fallback serves one process and loses every nonce, pass record and link on restart. Pass stores: kvStores(kv, { chainId, contract }) (Redis, Upstash, Vercel KV), or stores: memoryStores() to run one instance deliberately.`,
    );
  }
  warn(
    `[erc8426/issuer] no ${names} store${missing.length > 1 ? "s" : ""} configured: falling back to the in-memory store${missing.length > 1 ? "s" : ""} (one process, lost on restart). Production refuses this; pass stores: kvStores(kv, { chainId, contract }) or an explicit memoryStores().`,
  );
  const defaults = memoryStores({ now });
  return {
    nonces: given.nonces ?? defaults.nonces,
    passes: given.passes ?? defaults.passes,
    links: given.links ?? defaults.links,
  };
}

/// Build an issuer. Validates the configuration up front (IssuerConfigError)
///  so a setup the spec forbids never serves a request.
export function createIssuer(options: CreateIssuerOptions): Issuer {
  const config = resolveConfig(options);

  const providers = options.providers;
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new IssuerConfigError("providers must list at least one provider: a manifest MUST contain at least one format");
  }
  const seen = new Set<string>();
  for (const p of providers) {
    if (!p || typeof p.format !== "string" || p.format === "") throw new IssuerConfigError("every provider needs a format key");
    if (seen.has(p.format)) throw new IssuerConfigError(`two providers claim the format "${p.format}"`);
    if (!isFileProvider(p) && typeof (p as PassFormatProvider).acquisitionUrl !== "function") {
      throw new IssuerConfigError(`provider "${p.format}" needs acquisitionUrl or passFile`);
    }
    seen.add(p.format);
  }
  if (typeof options.render !== "function") throw new IssuerConfigError("render is required: it describes the pass for a token and holder");

  const now = options.now ?? Date.now;
  const chain =
    options.chain ?? (options.publicClient ? publicClientChainReader(options.publicClient, { blockTag: options.blockTag ?? "latest" }) : undefined);
  if (!chain) throw new IssuerConfigError("pass publicClient or chain: check (2), the fresh entitlement read, needs a chain reader");
  const verifier = options.verifier ?? (options.publicClient ? publicClientSignatureVerifier(options.publicClient) : eoaSignatureVerifier());
  const is1155 = config.standard === "erc1155";
  const entitlement = options.entitlement ?? (is1155 ? minimumBalance() : ownerOnly());
  let manifestIssuer: PassIssuerIdentity | undefined;
  if (options.manifestIssuer !== undefined) {
    const parsed = parsePassIssuer(options.manifestIssuer, "manifestIssuer");
    if (!parsed.ok) throw new IssuerConfigError(parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    manifestIssuer = parsed.issuer;
  }
  const stores = resolveStores(options, config, now);
  if (is1155 && typeof stores.passes.accounts !== "function") {
    throw new IssuerConfigError(
      'standard "erc1155" needs a pass store with accounts(tokenId): the issuer keeps one record per id and holding account and must list the accounts it issued to (memoryStores and kvStores provide it)',
    );
  }
  // The record key: per token for ERC-721, per id and account for ERC-1155.
  const keyOf = (tokenId: string, account?: string | null) => passKeyFor(tokenId, is1155 ? account : null);
  const bindingOf = (record: PassRecord, kind: LinkBinding["kind"], name: string): LinkBinding => ({
    kind,
    tokenId: record.tokenId,
    ...(record.account ? { account: record.account } : {}),
    name,
    generation: record.generation,
    ...(kind === "action" && record.linkSubjects?.[name] !== undefined ? { subject: record.linkSubjects[name] } : {}),
  });
  const keyring = resolveLinkKeyring(options, config);
  const onError =
    options.onError ?? ((error: unknown, ctx: IssuerErrorContext) => console.error(`[erc8426/issuer] ${ctx.operation} failed`, error));
  const fileProviders = providers.filter(isFileProvider);
  const nowSeconds = () => Math.floor(now() / 1000);
  const base = `${config.baseUrl}${config.basePath}`;

  const token = (tokenId: string) => tokenRef(config.chainId, config.contract, tokenId, config.standard);
  const passUri = (tokenId: string | number | bigint) => `${base}/${normalizeTokenId(tokenId)}`;
  const challengeUri = (tokenId: string | number | bigint, action: string = ACQUIRE_ACTION) =>
    `${passUri(tokenId)}/challenge${action === ACQUIRE_ACTION ? "" : `?action=${encodeURIComponent(action)}`}`;
  const linkUrl = (t: string) => `${base}/links/${t}`;
  const downloadUrl = (t: string) => `${base}/passes/${t}`;
  // The record holds seeds; the URL carries the token derived from each.
  const linkUrls = async (record: PassRecord) => {
    const out: Record<string, string> = {};
    for (const [action, seed] of Object.entries(record.links)) out[action] = linkUrl(await keyring.token(seed));
    return out;
  };
  // The store keys of every link and download the record currently holds.
  const digestsOf = (record: PassRecord) => Promise.all([...Object.values(record.links), ...Object.values(record.downloads)].map((seed) => keyring.digestOfSeed(seed)));

  // A record bound under another linkSecret (a rotation, a dev restart with
  // an ephemeral secret, or a 0.3.0 record with no stamp) has link rows the
  // current keyring can never reach: the digests it computes from the seeds
  // differ from the ones stored, so every link and download would answer
  // unknown_capability forever. Rewrite the bindings under the current
  // secret and stamp the record. The seeds themselves stay, so the URLs
  // the holder sees change (a secret rotation retires every old link, as
  // documented) but the record stays whole and the next claim works.
  async function rebind(record: PassRecord): Promise<boolean> {
    const id = await keyring.id();
    if (record.linkKeyring === id) return false;
    for (const [action, seed] of Object.entries(record.links)) {
      await stores.links.put(await keyring.digestOfSeed(seed), bindingOf(record, "action", action));
    }
    for (const [format, seed] of Object.entries(record.downloads)) {
      await stores.links.put(await keyring.digestOfSeed(seed), bindingOf(record, "download", format));
    }
    record.linkKeyring = id;
    return true;
  }

  // Mint links for whatever the record is missing: every capability action
  // and every file format. A link is a random seed in the record plus a
  // binding stored under the digest of the token derived from that seed;
  // the token itself is never written anywhere. Links already present are
  // kept (and re-bound first if the secret changed under them).
  async function fill(record: PassRecord): Promise<boolean> {
    let changed = await rebind(record);
    for (const action of config.capabilityActions) {
      // A link with a subject is minted for the subject that is open when
      // the pass is rendered (see syncSubjects), never ahead of it.
      if (config.actions[action]?.subject) continue;
      if (record.links[action]) continue;
      const seed = newLinkSeed();
      await stores.links.put(await keyring.digestOfSeed(seed), bindingOf(record, "action", action));
      record.links[action] = seed;
      changed = true;
    }
    for (const p of fileProviders) {
      if (record.downloads[p.format]) continue;
      const seed = newLinkSeed();
      await stores.links.put(await keyring.digestOfSeed(seed), bindingOf(record, "download", p.format));
      record.downloads[p.format] = seed;
      changed = true;
    }
    return changed;
  }

  // A record read through from a 0.2.x row (stores.ts, `migratedFrom`) is
  // settled on first use: rotated under a new serial with fresh links, and
  // the old serial pushed as superseded with reason "reset", so the holder's
  // installed pass says it was replaced and how to re-add it, rather than
  // sitting frozen with links that can never resolve again.
  async function settle(record: PassRecord): Promise<PassRecord> {
    if (!record.migratedFrom) return record;
    return rotateRecord(record, "owner_request", null);
  }

  async function loadOrCreate(tokenId: string, account?: Address): Promise<PassRecord> {
    if (is1155 && !account) throw new Error("an ERC-1155 pass record needs its account");
    let record = await stores.passes.get(keyOf(tokenId, account));
    if (record) record = await settle(record);
    if (!record) {
      const t = nowSeconds();
      record = {
        tokenId,
        ...(is1155 ? { account: account! } : {}),
        serial: newSerial(),
        generation: 0,
        lastIssuedTo: null,
        links: {},
        downloads: {},
        updatedAt: t,
        rotatedAt: t,
      };
      await fill(record);
      await stores.passes.put(record);
    } else if (await fill(record)) {
      await stores.passes.put(record);
    }
    return record;
  }

  // The subject an action's link should be minted for right now, for the
  // pass of `account`. Throws when it could not be told.
  const subjectTimeoutMs =
    typeof config.capability.subjectTimeoutMs === "number" && Number.isFinite(config.capability.subjectTimeoutMs) && config.capability.subjectTimeoutMs > 0
      ? config.capability.subjectTimeoutMs
      : 5000;
  // Given up after a while, like a throw: subjects are asked for one pass
  // at a time, and an answer that never came would hold the pass's turn.
  function answered<T>(action: string, what: string, ask: () => T | Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      (async () => ask())(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`action "${action}": ${what} did not answer within ${subjectTimeoutMs} ms`)), subjectTimeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  }
  // Whether `subject`, which a link of `action` is bound to, has closed.
  // Throws when it could not be told.
  async function subjectClosedNow(action: string, tokenId: string, account: Address, subject: string): Promise<boolean> {
    const raw = await answered(action, "subjectClosed", () => config.actions[action]!.subjectClosed!({ token: token(tokenId), account, action, subject }));
    if (typeof raw !== "boolean") throw new Error(`action "${action}": subjectClosed must answer true or false`);
    return raw;
  }
  async function subjectNow(action: string, tokenId: string, account: Address): Promise<string | null> {
    const raw = await answered(action, "subject", () => config.actions[action]!.subject!({ token: token(tokenId), account, action }));
    if (raw === null) return null;
    if (typeof raw !== "string" || raw === "" || raw.length > 128) throw new Error(`action "${action}": subject must be null or a string of 1 to 128 characters`);
    return raw;
  }

  // Bring the links of actions with a `subject` in line with what is open
  // now. A link whose own subject has closed (the action's `subjectClosed`
  // says so) has ENDED: its binding is deleted and its seed dropped, so it
  // resolves to nothing from here on. Where a subject is open and the
  // action has no link, a link is minted for it. What `subject` names is
  // never what ends a link: a node behind the opening of the newest subject
  // names the one before it, or none, and the holder's live link would be
  // deleted on that one answer. Nothing else
  // about the pass changes: the same serial, generation, other links and
  // acquisition URLs. That is why this is not a rotation, and why the next
  // link goes to the same installed pass.
  //
  // One pass at a time (a turn per pass, see `inTurn`). Inside a turn the
  // subjects are asked FIRST: `subject` and `subjectClosed` are the
  // integrator's code and may take a chain read's time, and a record read
  // before them and written after them would put an old pass back over a
  // rotation, a transfer or a retirement that landed meanwhile. (The record
  // is looked at once before `subjectClosed`, only to learn which subjects
  // to ask about; nothing of that look is written.) Then the stored record
  // is read, changed and written with nothing awaited in between, and a
  // link is ended only if it is still bound to the subject that was asked
  // about. Asking inside the turn keeps the answers in order too: an
  // answer that was slow to come cannot be applied after a newer one. A
  // record that is no longer the caller's (another serial or generation) is
  // left alone and reported as `stale`. Across instances there is no compare
  // and set on a record: two of them can each mint a link for one subject,
  // and the later write wins.
  //
  // `record` (which the caller goes on to render) is given the result. A
  // subject that could not be told leaves that action's link as it is and
  // is named in `untold`, so a render can leave the link out.
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const turn = (turns.get(key) ?? Promise.resolve()).then(run);
    const settled = turn.catch(() => undefined);
    turns.set(key, settled);
    void settled.then(() => {
      if (turns.get(key) === settled) turns.delete(key);
    });
    return turn;
  }
  async function syncSubjects(record: PassRecord, account: Address): Promise<{ untold: string[]; stale: boolean }> {
    const scoped = config.capabilityActions.filter((a) => config.actions[a]?.subject);
    if (scoped.length === 0) return { untold: [], stale: false };
    const key = passRecordKey(record);
    return inTurn(key, async () => {
      const untold: string[] = [];
      const open = new Map<string, string | null>();
      for (const action of scoped) {
        try {
          open.set(action, await subjectNow(action, record.tokenId, account));
        } catch (error) {
          onError(error, { operation: "subject", tokenId: record.tokenId });
          untold.push(action);
        }
      }
      // Which links are bound to something other than what is open now, and
      // whether that something has closed.
      const closed = new Map<string, { subject: string; closed: boolean }>();
      const seen = await stores.passes.get(key);
      if (seen && seen.serial === record.serial && seen.generation === record.generation) {
        for (const [action, now] of open) {
          const bound = seen.links[action] ? seen.linkSubjects?.[action] : undefined;
          if (bound === undefined || bound === now) continue;
          try {
            closed.set(action, { subject: bound, closed: await subjectClosedNow(action, record.tokenId, account, bound) });
          } catch (error) {
            onError(error, { operation: "subject", tokenId: record.tokenId });
            untold.push(action);
          }
        }
      }
      const stored = await stores.passes.get(key);
      if (!stored || stored.serial !== record.serial || stored.generation !== record.generation) return { untold, stale: true };
      // Nothing is awaited from here to the put.
      const endedSeeds: string[] = [];
      const minted: [string, string][] = [];
      for (const [action, now] of open) {
        const seed = stored.links[action];
        const bound = seed ? stored.linkSubjects?.[action] : undefined;
        if (seed ? bound === now : now === null) continue;
        if (seed && bound !== undefined) {
          // Bound to another subject than the open one. It ends only when
          // that subject was asked about just now and has closed.
          const asked = closed.get(action);
          if (!asked || asked.subject !== bound) {
            // The link changed while its subject was being asked about, or
            // the answer could not be had: left for the next time.
            if (!untold.includes(action)) untold.push(action);
            continue;
          }
          if (!asked.closed) continue;
        }
        // (A link with no subject on record, from before its action had
        // one, has nothing to ask about and is replaced.)
        if (seed) {
          endedSeeds.push(seed);
          delete stored.links[action];
          if (stored.linkSubjects) delete stored.linkSubjects[action];
        }
        if (now !== null) {
          const next = newLinkSeed();
          stored.linkSubjects = { ...(stored.linkSubjects ?? {}), [action]: now };
          stored.links[action] = next;
          minted.push([action, next]);
        }
      }
      if (endedSeeds.length > 0 || minted.length > 0) {
        if (stored.linkSubjects && Object.keys(stored.linkSubjects).length === 0) delete stored.linkSubjects;
        // The record first: from this moment an ended link resolves to
        // nothing even if deleting its binding below fails.
        await stores.passes.put(stored);
        for (const [action, seed] of minted) await stores.links.put(await keyring.digestOfSeed(seed), bindingOf(stored, "action", action));
        await stores.links.delete(await Promise.all(endedSeeds.map((seed) => keyring.digestOfSeed(seed))));
      }
      record.links = stored.links;
      if (stored.linkSubjects) record.linkSubjects = stored.linkSubjects;
      else delete record.linkSubjects;
      return { untold, stale: false };
    });
  }

  async function renderContent(record: PassRecord, owner: Address, superseded: SupersededReason | false): Promise<PassContent> {
    let links: Record<string, string> = {};
    const linkSubjects: Record<string, string> = {};
    if (!superseded) {
      // Only a pass that is issued carries links worth minting.
      const untold = record.lastIssuedTo !== null && !record.dark ? (await syncSubjects(record, record.lastIssuedTo)).untold : [];
      links = await linkUrls(record);
      for (const action of untold) delete links[action];
      for (const [action, subject] of Object.entries(record.linkSubjects ?? {})) if (links[action]) linkSubjects[action] = subject;
    }
    const content = await options.render({
      token: token(record.tokenId),
      owner,
      serial: record.serial,
      links,
      linkSubjects,
      superseded: Boolean(superseded),
      ...(superseded ? { supersededReason: superseded } : {}),
      ...(record.dark && !superseded ? { dark: true } : {}),
      updatedAt: record.updatedAt,
    });
    const out: PassContent = { ...content, serial: record.serial };
    if (superseded) {
      // Issuer requirements: the previous owner's pass SHOULD be updated,
      // invalidated, or visibly marked as superseded. Voided presents it as
      // expired on both platforms; its links are dead after rotation anyway.
      out.voided = true;
      out.links = [];
      out.supersededReason = superseded;
    }
    return out;
  }

  // The providers that push to installed passes.
  const pushers = () => providers.filter((p) => typeof p.notifyUpdate === "function");

  // Hand content to every provider that pushes. A failed push never fails
  // the caller: the state change it follows has already happened. Returns
  // whether every provider took it.
  async function send(ctx: PassContext, operation: string): Promise<boolean> {
    const targets = pushers();
    const results = await Promise.allSettled(targets.map((p) => p.notifyUpdate!(ctx)));
    results.forEach((r, i) => {
      if (r.status === "rejected") onError(r.reason, { operation: `${operation}:${targets[i]!.format}`, tokenId: ctx.token.tokenId });
    });
    return results.every((r) => r.status === "fulfilled");
  }

  // Render a pass and push it to its installed copies, now. What supersedes
  // a pass, takes it dark or brings it back goes through here and is never
  // held back; an update that follows a signal goes through `refresh`.
  async function notify(record: PassRecord, owner: Address, superseded: SupersededReason | false, operation: string): Promise<void> {
    if (pushers().length === 0) return;
    let content: PassContent;
    try {
      content = await renderContent(record, owner, superseded);
    } catch (error) {
      onError(error, { operation: `${operation}:render`, tokenId: record.tokenId });
      return;
    }
    await send({ token: token(record.tokenId), owner, content }, operation);
  }

  // A signal moves `updatedAt`: it "SHOULD change whenever PassUpdate is
  // emitted for the token". Only this field, on the stored record and in
  // the pass's turn: a record in hand was read before other awaits, and
  // written back whole it would undo what `refresh` wrote meanwhile.
  // `updatedAt` is in whole seconds, so the signals of one second after the
  // first write nothing. Returns the record as stored, or null where there
  // is none or `only` says it is not the pass that was meant.
  function touch(key: string, only: (stored: PassRecord) => boolean = () => true): Promise<PassRecord | null> {
    return inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!stored || !only(stored)) return null;
      const moved = Math.max(nowSeconds(), stored.updatedAt);
      if (moved !== stored.updatedAt) {
        stored.updatedAt = moved;
        await stores.passes.put(stored);
      }
      return stored;
    });
  }

  // What the rate keeps on a record belongs to one card and to what that
  // card was last sent as an update. A new serial is a new card, which has
  // been sent nothing and is owed nothing: its first update is not held
  // back by the signals of the card before it. A pass that goes dark is
  // told so outside the rate, and told again when it comes back, so the
  // content it was sent before says nothing about what it shows after;
  // nothing is kept while it is dark.
  function forgetUpdates(record: PassRecord): void {
    delete record.renderedAt;
    delete record.owedSince;
    delete record.pushedDigest;
  }

  const rate = config.updateRate;
  const intervalMs = rate ? rate.intervalSeconds * 1000 : 0;
  // `renderedAt` is in whole seconds, rounded up, so a wait can run up to a
  // second past the interval. Longer than that, the stamp is from a clock
  // that runs ahead of this one.
  const LONGEST_WAIT_MS = intervalMs + 1000;
  // How long until a pass may be rendered for a signal again, by its record.
  const dueIn = (stored: PassRecord) => (stored.renderedAt === undefined ? 0 : stored.renderedAt * 1000 + intervalMs - now());
  const issuedLive = (stored: PassRecord) => stored.lastIssuedTo !== null && !stored.dark;

  // A render or a push that has not settled after this long is given up, so
  // that one call that never answers (a socket left open, a provider that
  // hangs) holds its pass, and what waits behind that pass, no longer. The
  // work itself cannot be called off: a push given up may still land.
  const UPDATE_LIMIT_MS = 30_000;
  type Timer = { ref?(): unknown; unref?(): unknown };
  function settlesInTime<T>(what: string, work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within ${UPDATE_LIMIT_MS / 1000} s`)), UPDATE_LIMIT_MS);
        (timer as Timer).unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  // A pass store that hands back only the members it knows (a table with
  // named columns) loses what the rate keeps. The rate is then not kept at
  // all, which is safe (every signal is rendered and pushed, as before
  // there was a rate), and the operator is told once.
  const warning = options.onWarning ?? ((message: string) => console.warn(message));
  let storeWarned = false;
  function storeDoesNotKeep(member: string): void {
    if (storeWarned) return;
    storeWarned = true;
    warning(
      `[erc8426/issuer] the pass store did not hand back PassRecord.${member}, which the rate per pass (updateRate) keeps in the record: every signal is rendered and pushed until it does. A PassStore must store the record whole.`,
    );
  }

  // What an update is compared by: the account, the content, and whatever
  // each provider says decides its push beside the content (`pushInputs`:
  // a template, a language, the message it would set).
  async function pushDigest(ctx: PassContext): Promise<string> {
    const inputs = await Promise.all(
      pushers().map(async (p) => [p.format, typeof p.pushInputs === "function" ? await p.pushInputs(ctx) : null] as const),
    );
    return digestOf([ctx.owner, ctx.content, inputs]);
  }

  // The rate per pass (Pass Issuer requirements), in one place. Every
  // update that follows a signal comes through here: a PassUpdate or a
  // BatchPassUpdate, an action's notifyUpdate, an ERC-1155 transfer that
  // changed a balance. "A Pass Issuer SHOULD therefore keep the renders and
  // pushes for each pass within a rate it documents, coalescing signals
  // that arrive faster, however many arrive and whoever causes them":
  //  - A pass is rendered for a signal at most once per interval. The first
  //    signal is rendered at once. One that arrives inside the interval is
  //    put off: the record is marked as owed an update (`owedSince`), and
  //    one render when the interval ends answers every signal that arrived
  //    meanwhile. It reads the state as it is then, so the newest state is
  //    what reaches the pass.
  //  - The mark is in the store before the signal's caller is answered, and
  //    it stays until a render that began after the signal has completed.
  //    So the update does not depend on this process: its timer is the
  //    fast path (see `owe`), and where the process is gone, the pass's
  //    next signal or `sendOwed` on any instance makes the update. A render
  //    that throws or does not settle leaves the pass owed in the same way.
  //  - "SHOULD NOT push to a pass whose content is unchanged": content with
  //    the digest of the last content pushed is rendered and not pushed.
  //    The digest only ever names content every provider took: a push that
  //    was refused or did not settle, or content with no digest, removes
  //    it, so the next update is pushed whatever it renders. The first
  //    update of a card is always pushed: its copies were acquired at
  //    different moments, and only a push tells the issuer what all of
  //    them show. `pushUnchanged` switches the comparison off.
  //  - Nothing is counted, so nothing runs out: "SHOULD NOT bound them by a
  //    count kept for each token, since one account can fill a count for a
  //    token before another account claims". What is kept is the time of
  //    the last render, for each pass, in its own record.
  //  - "never holding back the update that supersedes, retires, or takes
  //    dark a pass": none of those comes through here (see `notify`), and a
  //    signal's fresh read is taken before this is reached, whatever the
  //    rate says, so a loss is found and acted on at once.
  // The record carries the rate, so a signal that reaches another instance
  // inside the interval is held there too. There is no compare and set on
  // a record: two instances that take the same turn in the same moment
  // both render, which costs a second render (and a second push of the
  // same content, where it changed). A whole record written by another
  // instance between a read and a write here can likewise put an older
  // digest back, or take the owed mark off: the first costs a push of
  // content the pass already shows, or, where the content has since gone
  // back to exactly what the older digest names, holds that change until
  // the pass's next signal; the second leaves the update to the timer of
  // the process that put it off. Within this process a signal writes the
  // record only in the pass's turn, on the record as stored (see `touch`),
  // so one signal does not do that to another.
  //
  // `owed`: this is not a signal but an update one was put off to (the
  // timer, or the sweep). It marks nothing, since the mark it came for
  // stands, and it is told when it was not the pass's turn.
  async function refresh(record: PassRecord, holder: Address, owed?: OwedTry): Promise<void> {
    if (pushers().length === 0) return;
    const key = passRecordKey(record);
    const ctxOf = (content: PassContent): PassContext => ({ token: token(record.tokenId), owner: holder, content });
    // Still the card that was rendered: not superseded, retired or taken
    // dark since. A dark pass is dark only because of the content the
    // platform holds for it, so live content rendered before it went dark
    // is never sent after.
    const live = (stored: PassRecord | null): stored is PassRecord => stored !== null && stored.serial === record.serial && issuedLive(stored);

    if (!rate) {
      // No rate: every signal is rendered and pushed, changed or not.
      let content: PassContent;
      try {
        content = await renderContent(record, holder, false);
      } catch (error) {
        onError(error, { operation: "update:render", tokenId: record.tokenId });
        return;
      }
      const current = await stores.passes.get(key);
      if (!live(current)) return;
      await send(ctxOf(content), "update");
      // What a run with the rate on left in the record says nothing of
      // this push: it goes, so that switching the rate on again does not
      // compare against it.
      if (current.renderedAt !== undefined || current.owedSince !== undefined || current.pushedDigest !== undefined) {
        await inTurn(key, async () => {
          const stored = await stores.passes.get(key);
          if (!live(stored)) return;
          forgetUpdates(stored);
          await stores.passes.put(stored);
        });
      }
      return;
    }

    const turn = await inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!live(stored)) return null;
      let wait = dueIn(stored);
      if (wait > 0) {
        // Inside the interval: the signal is put off, and the record says so.
        let marked = owed !== undefined || stored.owedSince === stored.renderedAt;
        if (wait > LONGEST_WAIT_MS) {
          // Stamped by a clock that runs ahead of this one. The pass is
          // held one interval from now, not until that clock's time comes.
          stored.renderedAt = Math.ceil(now() / 1000);
          wait = dueIn(stored);
          marked = false;
        }
        if (marked) return { wait };
        stored.owedSince = stored.renderedAt;
        await stores.passes.put(stored);
        // An update that is put off lives in this mark. A store that does
        // not hand it back cannot be given one: the pass is rendered now.
        const kept = await stores.passes.get(key);
        if (kept?.owedSince === stored.owedSince && kept?.renderedAt === stored.renderedAt) return { wait };
        storeDoesNotKeep(kept?.renderedAt === stored.renderedAt ? "owedSince" : "renderedAt");
      }
      // This render answers every signal up to now. The mark, if there is
      // one, stays until the render has completed (see below).
      const mark = stored.owedSince;
      stored.renderedAt = Math.ceil(now() / 1000);
      await stores.passes.put(stored);
      return { wait: 0, mark };
    });
    if (!turn) return;
    if (turn.wait > 0) {
      if (owed) owed.waiting = true;
      return owe(record, turn.wait);
    }
    const answered = turn.mark;

    // One update of a pass at a time, in the order the turns were taken, so
    // an older render is never pushed after a newer one.
    await inTurn(`update:${key}`, async () => {
      let content: PassContent;
      try {
        content = await settlesInTime("the render", renderContent(record, holder, false));
      } catch (error) {
        onError(error, { operation: "update:render", tokenId: record.tokenId });
        // Not made: the pass is owed this update, at the end of the
        // interval this try began.
        await inTurn(key, async () => {
          const stored = await stores.passes.get(key);
          if (!live(stored) || stored.owedSince !== undefined) return;
          stored.owedSince = stored.renderedAt;
          await stores.passes.put(stored);
        });
        owe(record, intervalMs);
        return;
      }
      const ctx = ctxOf(content);
      // No digest (the comparison is off, or the content cannot be given
      // one): pushed, as every update was before there was a rate.
      const digest = rate.pushUnchanged ? undefined : await pushDigest(ctx).catch(() => undefined);
      // The mark comes off only where no signal was put off since this
      // render's turn was taken: one that was is behind this render, which
      // may have read the state before that signal's change.
      const made = (stored: PassRecord): boolean => {
        if (stored.owedSince === undefined || stored.owedSince !== answered) return false;
        delete stored.owedSince;
        return true;
      };
      const push = await inTurn(key, async () => {
        const stored = await stores.passes.get(key);
        if (!live(stored)) return false;
        if (stored.renderedAt === undefined) storeDoesNotKeep("renderedAt");
        if (digest === undefined || stored.pushedDigest !== digest) return true;
        // Unchanged: the update is made with nothing to send.
        if (made(stored)) await stores.passes.put(stored);
        return false;
      });
      if (!push) return;
      const taken = await settlesInTime("the push", send(ctx, "update")).catch((error: unknown) => {
        onError(error, { operation: "update:push", tokenId: record.tokenId });
        return false;
      });
      await inTurn(key, async () => {
        const stored = await stores.passes.get(key);
        if (!live(stored)) return;
        // Only what every provider took is remembered as pushed. After a
        // push that was refused or given up, or one with no digest, what
        // the copies show is not known, and the next update is pushed.
        const pushed = taken ? digest : undefined;
        const answeredNow = made(stored);
        if (!answeredNow && stored.pushedDigest === pushed) return;
        if (pushed === undefined) delete stored.pushedDigest;
        else stored.pushedDigest = pushed;
        await stores.passes.put(stored);
      });
    });
  }

  // Render a pass for a request: the manifest, or a pass file. That content
  // reaches a copy with no push (and every copy, where the provider keeps
  // one object for them all). Where it is not the content the pass was last
  // pushed, a signal was missed or the content moves with time, and the
  // digest no longer says what every copy shows: it is forgotten, so the
  // pass's next update is pushed whatever it renders.
  async function renderForRequest(record: PassRecord, owner: Address): Promise<PassContent> {
    const content = await renderContent(record, owner, false);
    if (!rate || rate.pushUnchanged) return content;
    const key = passRecordKey(record);
    const digest = await pushDigest({ token: token(record.tokenId), owner, content }).catch(() => undefined);
    await inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!stored || stored.serial !== record.serial || stored.pushedDigest === undefined || stored.pushedDigest === digest) return;
      delete stored.pushedDigest;
      await stores.passes.put(stored);
    });
    return content;
  }

  // The fast path for an update that was put off: a timer in this process,
  // for the end of the pass's interval. The update itself is owed by the
  // record (`owedSince`), not by this timer, so nothing is lost with the
  // process: see `sendOwed`. When the timer runs it takes the pass's whole
  // update again, the fresh read first, and the rate decides as it does for
  // a signal (the pass may have been rendered by another instance since,
  // and then nothing is left to do).
  //
  // One timer for each pass. After it has run, the record says what is
  // left: nothing, or a signal that arrived while the update was being
  // made, which is owed the next one, or the same update still, where the
  // read could not be taken or the render failed. Nobody is waiting to hear
  // of that failure (the signal was answered when it arrived), so it is
  // tried again an interval later, OWED_ATTEMPTS times in all, and after
  // that left to the pass's next signal and to `sendOwed`.
  //
  // The timer does not keep a process alive by itself where the runtime
  // can say so (Node, Bun): a script that is done exits, as it did before
  // there was a rate. `updatesSettled` waits for what this process has a
  // timer for, and holds the process for as long as it is awaited.
  const OWED_ATTEMPTS = 3;
  const owing = new Map<string, { settled: Promise<void>; timer: Timer }>();
  // One at a time, as a BatchPassUpdate's passes and the sweep's are taken:
  // the passes a batch put off fall due together, and their renders and
  // pushes would otherwise all start at once.
  let paying: Promise<void> = Promise.resolve();
  function owe(pass: Pick<PassRecord, "tokenId" | "account">, waitMs: number, attempt = 1): void {
    const key = passRecordKey(pass);
    if (owing.has(key)) return;
    let timer!: Timer;
    const settled = new Promise<void>((resolve) => {
      // Resolved whatever `pay` does: nothing is listening for a throw.
      const run = () => void (paying = paying.then(() => pay(key, pass.tokenId, pass.account, attempt)).then(resolve, resolve));
      timer = setTimeout(run, Math.min(Math.max(waitMs, 0), LONGEST_WAIT_MS)) as Timer;
    });
    timer.unref?.();
    owing.set(key, { settled, timer });
  }

  // Make the update of one owed pass, if it is still owed. Throws when the
  // fresh read could not be taken (ERC-1155), as the signal's own path does.
  async function makeOwed(tokenId: string, account: Address | undefined): Promise<OwedTry> {
    const tried: OwedTry = {};
    if (is1155) await refreshAccount(tokenId, account!, tried);
    else await refreshToken(tokenId, tried);
    return tried;
  }

  async function pay(key: string, tokenId: string, account: Address | undefined, attempt: number): Promise<void> {
    let before: PassRecord | null = null;
    let tried: OwedTry = {};
    try {
      before = await stores.passes.get(key);
      // Made already, by a signal or by another instance, or the card is gone.
      if (!before || before.owedSince === undefined) return;
      tried = await makeOwed(tokenId, account);
    } catch (error) {
      onError(error, { operation: "update:read", tokenId });
    } finally {
      owing.delete(key);
    }
    const after = await stores.passes.get(key);
    if (!before || !after || after.owedSince === undefined || !issuedLive(after)) return;
    const wait = dueIn(after) > 0 ? dueIn(after) : intervalMs;
    // A signal was put off since this try began (it found this timer
    // still set, and set none): it is owed the next update.
    if (after.owedSince !== before.owedSince) return owe(after, wait);
    if (tried.waiting) {
      // Not this pass's turn. A wait of under a second is this timer a
      // moment early (`renderedAt` is rounded up): it is set again. A
      // longer one is a render another instance, or a signal here, has
      // just begun: the mark is that render's to take off, and its
      // process's to try again.
      if (dueIn(after) <= 1000) owe(after, wait, attempt);
      return;
    }
    // Not made: the read could not be taken, the render failed, or the
    // read found nothing to render for now. The same update is still owed.
    if (attempt < OWED_ATTEMPTS) owe(after, wait, attempt + 1);
  }

  // The sweep: make every owed update whose turn has come, whichever
  // process put it off. See `Issuer.sendOwed`.
  async function sendOwed(): Promise<OwedSummary> {
    const summary: OwedSummary = { made: 0, left: 0 };
    if (!rate) return summary;
    if (typeof stores.passes.owed !== "function") {
      throw new IssuerConfigError(
        "sendOwed needs a pass store with owed(): it lists the records whose owedSince is set, so that an update put off by a process that is gone can be found (memoryStores and kvStores provide it)",
      );
    }
    for (const key of await stores.passes.owed()) {
      const stored = await stores.passes.get(key);
      if (!stored || stored.owedSince === undefined || !issuedLive(stored)) continue;
      const wait = dueIn(stored);
      if (wait > 0 && wait <= LONGEST_WAIT_MS) {
        // Not its turn yet. Where this process lives that long, its timer
        // makes it; otherwise the next sweep does.
        owe(stored, wait);
        summary.left++;
        continue;
      }
      try {
        await makeOwed(stored.tokenId, stored.account);
      } catch (error) {
        onError(error, { operation: "update:read", tokenId: stored.tokenId });
      }
      const after = await stores.passes.get(key);
      if (after && after.owedSince !== undefined && issuedLive(after)) summary.left++;
      else summary.made++;
    }
    return summary;
  }

  // What `updatesSettled` waits for, at most: one interval for the timer,
  // and a render and a push that each run to their limit.
  const SETTLE_LIMIT_MS = LONGEST_WAIT_MS + 2 * UPDATE_LIMIT_MS;
  async function updatesSettled(): Promise<void> {
    const until = Date.now() + SETTLE_LIMIT_MS;
    // A timer that ran before its pass's turn sets the next one, so look
    // again until none is left.
    while (owing.size > 0 && Date.now() < until) {
      const waiting = [...owing.values()];
      for (const { timer } of waiting) timer.ref?.();
      await Promise.all(waiting.map(({ settled }) => settled));
    }
  }

  // Retire every link and download token the record holds and mint fresh
  // ones under a NEW serial, then push the old serial as superseded (voided,
  // no links). Every copy of the old pass, the holder's own and any that
  // leaked (a forwarded .pkpass, a shared Google save link), refreshes into
  // a dead card and never receives the new links. That is what makes a
  // rotation on the owner's request a remedy for a leak: the owner re-adds
  // the new pass by fetching the manifest again with an acquire proof.
  //  - "transfer": the holder of record is cleared until the next claim.
  //  - "claim": a new account's first claim; it becomes the holder.
  //  - "owner_request": the holder of record is unchanged.
  //  `block` dates the pass of a "claim" (the block the claimer was admitted
  //  at). A "transfer" leaves nobody issued, so no date; an "owner_request"
  //  keeps the holder and the date.
  async function rotateRecord(record: PassRecord, reason: RotationReason, holder: Address | null, block?: bigint): Promise<PassRecord> {
    // So the deletes below hit the rows that exist under the current secret.
    if (await rebind(record)) await stores.passes.put(record);
    const { migratedFrom: _settled, ...base } = record;
    const next: PassRecord = {
      ...base,
      generation: record.generation + 1,
      serial: newSerial(),
      lastIssuedTo: reason === "transfer" ? null : reason === "claim" ? holder : record.lastIssuedTo,
      links: {},
      downloads: {},
      rotatedAt: nowSeconds(),
    };
    delete next.linkSubjects;
    forgetUpdates(next);
    // A retired pass is gone, not dark: the next claim starts a new one.
    if (reason === "transfer") delete next.dark;
    if (reason !== "owner_request") {
      dateIssuance(next, reason === "claim" ? block : undefined);
    }
    await fill(next);
    // The record is the source of truth for which tokens are current, so it
    // is written first: from this moment the old tokens resolve to nothing
    // even if deleting them below fails.
    await stores.passes.put(next);
    await stores.links.delete(await digestsOf(record));
    // A new account's claim is a change of hands like an observed transfer;
    // only the owner's own request keeps the holder, and its pass says so.
    if (record.lastIssuedTo) await notify(record, record.lastIssuedTo, reason === "owner_request" ? "reset" : "transfer", "supersede");
    return next;
  }

  // A burned token: void the holder's installed passes without rendering
  // (render would read a token that no longer exists) and retire every link
  // and download. Nothing is minted in their place; a re-mint starts over.
  async function burnRecord(record: PassRecord): Promise<void> {
    if (await rebind(record)) await stores.passes.put(record);
    const { migratedFrom: _settled, ...base } = record;
    const next: PassRecord = {
      ...base,
      generation: record.generation + 1,
      serial: newSerial(),
      lastIssuedTo: null,
      links: {},
      downloads: {},
      rotatedAt: nowSeconds(),
    };
    delete next.linkSubjects;
    forgetUpdates(next);
    await stores.passes.put(next);
    await stores.links.delete(await digestsOf(record));
    const holder = record.lastIssuedTo;
    if (!holder) return;
    if (pushers().length === 0) return;
    const t = token(record.tokenId);
    let content: PassContent;
    try {
      content = options.renderBurned
        ? await options.renderBurned({ token: t, serial: record.serial, owner: holder })
        : {
            serial: record.serial,
            organizationName: config.domain,
            description: `Token ${record.tokenId} no longer exists`,
            title: "No longer exists",
            primary: [{ key: "status", label: "STATUS", value: "Burned" }],
          };
    } catch (error) {
      onError(error, { operation: "burn:render", tokenId: record.tokenId });
      return;
    }
    await send({ token: t, owner: holder, content: { ...content, serial: record.serial, voided: true, links: [] } }, "burn");
  }

  // ERC-1155 binding: an issued account was read below the minimum.
  //  - "retire": as an observed ERC-721 transfer. Links and acquisition
  //    URLs are retired, the old serial is pushed as superseded, and the
  //    account is no longer issued to, so its return is a first claim.
  //  - "dark" (no capability links exist): the acquisition URLs are still
  //    retired, since in the gated configuration they are possession proofs
  //    for the download. The serial stays, and the pass is pushed with
  //    `dark` set.
  // ERC-721: always retired, as an observed transfer.
  async function lose(record: PassRecord): Promise<"retired" | "dark"> {
    if (!is1155 || config.lostEntitlement === "retire") {
      await rotateRecord(record, "transfer", null);
      return "retired";
    }
    const next = await replaceDownloads({ ...record, dark: true, updatedAt: Math.max(nowSeconds(), record.updatedAt) });
    if (next.lastIssuedTo) await notify(next, next.lastIssuedTo, false, "dark");
    return "dark";
  }

  // Replace a record's acquisition URLs and nothing else: same serial, same
  // card. The old URLs stop resolving. What the rate kept goes with them
  // (see forgetUpdates): this is how a pass goes dark, and the record in
  // hand was read before awaits, so what it says of the last update may be
  // older than what `refresh` wrote since.
  async function replaceDownloads(record: PassRecord): Promise<PassRecord> {
    if (await rebind(record)) await stores.passes.put(record);
    const retired = await Promise.all(Object.values(record.downloads).map((seed) => keyring.digestOfSeed(seed)));
    const next: PassRecord = { ...record, downloads: {} };
    forgetUpdates(next);
    await fill(next);
    await stores.passes.put(next);
    await stores.links.delete(retired);
    return next;
  }

  // The newest block the chain reader has, and whether `account` is entitled
  // at exactly that block. Null only when the reader cannot name a block at
  // all (it has no `blockNumber`). A head that could not be fetched, or a
  // read the node cannot answer at the block it just named (a load balanced
  // provider that answers the two calls from different nodes), throws.
  async function readAtHead(t: TokenRef, account: Address, action: string): Promise<{ block: bigint; result: EntitlementResult } | null> {
    if (typeof chain?.blockNumber !== "function") return null;
    const head = await chain.blockNumber();
    const result = await checkEntitlement(entitlement, { token: t, account, action, reader: chain, now: now(), blockNumber: head });
    return { block: head, result };
  }
  async function entitledAtHead(id: string, account: Address): Promise<{ block: bigint; entitled: boolean } | null> {
    const at = await readAtHead(token(id), account, ACQUIRE_ACTION);
    return at && { block: at.block, entitled: at.result.entitled };
  }

  // The read that admits a claim. A pass is dated by the block at
  // which its account was read as entitled: that block is what a later loss
  // is tested against (see loseIfVerified), and what keeps an older transfer
  // log from being held against the pass (see checkHoldings). So the read
  // that admits is the read that dates: the head is named first, the read is
  // taken at it, and the one answer both admits the account and dates its
  // pass. A second read taken to date a pass admitted at `latest` could
  // reach a node behind the first, say "not entitled" for an account that
  // holds, and leave the pass with no block and so with no test.
  //
  // The claim's nonce is spent by the time this runs, and a failed claim
  // costs the holder a new signature, so a read the node could not answer at
  // the head it named is tried again before the request is given up (503).
  //
  // The node that names the head can itself be behind the block the account
  // received its unit in, and then the read at that head says "not
  // entitled" for an account that holds: the holder who claims right after
  // a mint. So a "not entitled" at the head is compared with one read at
  // the reader's own tag. Where that one agrees, the account is refused.
  // Where it says entitled the nodes disagree, which is no answer: it is
  // tried again, and given up as a read that could not be taken, never as a
  // refusal and never as a loss.
  const ADMIT_ATTEMPTS = 3;
  async function tryRead<T>(read: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await read();
      } catch (error) {
        if (attempt >= ADMIT_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
      }
    }
  }
  function admitAtHead(request: { token: TokenRef; account: Address; action: string }): Promise<{ block: bigint; result: EntitlementResult } | null> {
    return tryRead(async () => {
      const at = await readAtHead(request.token, request.account, request.action);
      if (!at || at.result.entitled) return at;
      const latest = await checkEntitlement(entitlement, { token: request.token, account: request.account, action: request.action, reader: chain!, now: now() });
      if (!latest.entitled) return at;
      throw new Error(`the read at block ${at.block} and the read at the reader's tag disagree`);
    });
  }

  // The block a loss is tested against: the later of the block the pass was
  // issued at and the block of its holder's latest claim. Undefined for a
  // pass with neither (the reader cannot name a block, or the pass was
  // issued by a version that did not date passes), and for a pass whose
  // blocks are not marked as read at (`datedByRead`): an earlier version
  // stored a head no read was taken at, which says nothing about where the
  // account held.
  function datedAt(record: PassRecord): bigint | undefined {
    if (!record.datedByRead) return undefined;
    const issued = record.issuedAtBlock === undefined ? undefined : BigInt(record.issuedAtBlock);
    const held = record.heldAtBlock === undefined ? undefined : BigInt(record.heldAtBlock);
    if (issued === undefined) return held;
    return held !== undefined && held > issued ? held : issued;
  }

  // The block an earlier version left on a record that has no mark: the
  // later of its two. Not a block a loss is tested against (0.5.0 stored a
  // head no read was taken at), but a head the issuer had seen by the time
  // it issued the pass, so it still serves as a floor in two places: a
  // claim by another account that was read below it is behind the issuance
  // (see recordIssuance), and the pass is not dated again below it (see
  // heldAt). Undefined for a marked record and for one with no block.
  function unmarkedBlock(record: PassRecord): bigint | undefined {
    if (record.datedByRead) return undefined;
    const issued = record.issuedAtBlock === undefined ? undefined : BigInt(record.issuedAtBlock);
    const held = record.heldAtBlock === undefined ? undefined : BigInt(record.heldAtBlock);
    if (issued === undefined) return held;
    return held !== undefined && held > issued ? held : issued;
  }

  // The block the pass's URLs were issued at, where a read was taken at it:
  // what a transfer log is tested against. A log from that block or an
  // earlier one says nothing about this pass, since the account was read as
  // entitled after whatever the log reports and only then got its URLs.
  function issuedBlock(record: PassRecord): bigint | undefined {
    return record.datedByRead && record.issuedAtBlock !== undefined ? BigInt(record.issuedAtBlock) : undefined;
  }

  // Date an issuance by the block its admitting read was taken at, or leave
  // the pass with no block where there is none.
  function dateIssuance(record: PassRecord, block: bigint | undefined): void {
    if (block !== undefined) {
      record.issuedAtBlock = block.toString();
      record.datedByRead = true;
    } else {
      delete record.issuedAtBlock;
      delete record.datedByRead;
    }
    delete record.heldAtBlock;
    delete record.reportedAtBlock;
  }

  // The block a transfer log reported for a pass with no date (see
  // `PassRecord.reportedAtBlock`).
  function reportedBlock(record: PassRecord): bigint | undefined {
    return !record.datedByRead && record.reportedAtBlock !== undefined ? BigInt(record.reportedAtBlock) : undefined;
  }

  // What a loss of this pass is tested against: its date, or for a pass
  // with none the block a transfer log reported. A node cannot name a head
  // at or after that block without having reached the transfer, so a loss
  // read there is acted on. A log can be delivered late, from before the
  // pass was issued, so where the record carries an earlier version's block
  // the later of the two is used: a head below that block is behind the
  // issuance whatever a log reported. What that leaves is a pass with no
  // block at all (or a 0.5.0 head that lay below the read that admitted
  // it): a log from before its issuance, delivered late, and then, at any
  // time until the pass is dated, a read through a node that is also behind
  // the issuance.
  function lossFloor(record: PassRecord): bigint | undefined {
    const dated = datedAt(record);
    if (dated !== undefined) return dated;
    const reported = reportedBlock(record);
    if (reported === undefined) return undefined;
    const unmarked = unmarkedBlock(record);
    return unmarked !== undefined && unmarked > reported ? unmarked : reported;
  }

  // Keep the block of a transfer log that named an account whose pass has
  // no date. The read the log brings about may not settle the matter (the
  // node naming the head is a block behind the log, or the account reads as
  // holding at the tag): without this the log's block would be gone, and
  // with it the only thing a loss of this pass can be tested against.
  async function reportAt(record: PassRecord, block: bigint): Promise<void> {
    if (record.lastIssuedTo === null || record.dark || datedAt(record) !== undefined) return;
    const before = reportedBlock(record);
    if (before !== undefined && block <= before) return;
    const key = passRecordKey(record);
    await inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!stored || stored.serial !== record.serial || stored.generation !== record.generation || stored.lastIssuedTo === null || stored.datedByRead) return;
      const had = reportedBlock(stored);
      if (had === undefined || block > had) {
        stored.reportedAtBlock = block.toString();
        await stores.passes.put(stored);
      }
      if (stored.reportedAtBlock !== undefined) record.reportedAtBlock = stored.reportedAtBlock;
    });
  }

  // A claim by the account the pass is already issued to: the same pass,
  // read as entitled at `block`. Noted, so that a node behind this claim
  // cannot take the pass (a rental that ended unread and was taken up
  // again, a pass issued before passes were dated). Written in the pass's
  // turn on a record read there, and only this one field: the record the
  // caller holds was read before other awaits and may be behind.
  //
  // Not in the public configuration. There the manifest is served to anyone
  // and a request is not a claim by the holder: noting each one would be a
  // write per token per block that any visitor can cause. A public pass
  // keeps the block it was issued at; one with no block at all (issued by a
  // version that did not date passes) is dated here, once.
  async function heldAt(record: PassRecord, block: bigint | undefined): Promise<void> {
    if (block === undefined) return;
    const before = datedAt(record);
    if (before !== undefined && (config.mode === "public" || block <= before)) return;
    const key = passRecordKey(record);
    await inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!stored || stored.serial !== record.serial || stored.generation !== record.generation || stored.lastIssuedTo === null) return;
      const dated = datedAt(stored);
      if (dated === undefined || block > dated) {
        if (!stored.datedByRead) {
          // Not below a block an earlier version stored: a node that far
          // behind can read the account as entitled from an earlier holding
          // period, and a pass dated there would be taken by the next node
          // that is behind its real issuance.
          // Nor below the block of a transfer log that named the account:
          // the read would be of the state before that transfer.
          const stored0 = unmarkedBlock(stored);
          const reported = reportedBlock(stored);
          const floor = stored0 !== undefined && reported !== undefined ? (stored0 > reported ? stored0 : reported) : (stored0 ?? reported);
          if (floor !== undefined && block < floor) return;
          // A block an earlier version left is not one a read was taken
          // at: it goes, so it is never tested against beside this one.
          delete stored.issuedAtBlock;
          delete stored.heldAtBlock;
          delete stored.reportedAtBlock;
        }
        stored.heldAtBlock = block.toString();
        stored.datedByRead = true;
        await stores.passes.put(stored);
      }
      // The caller's copy is given the dates as stored.
      delete record.issuedAtBlock;
      delete record.heldAtBlock;
      delete record.datedByRead;
      delete record.reportedAtBlock;
      if (stored.reportedAtBlock !== undefined) record.reportedAtBlock = stored.reportedAtBlock;
      if (stored.issuedAtBlock !== undefined) record.issuedAtBlock = stored.issuedAtBlock;
      if (stored.heldAtBlock !== undefined) record.heldAtBlock = stored.heldAtBlock;
      if (stored.datedByRead) record.datedByRead = true;
    });
  }

  // A pass with no block to test a loss against (issued by an earlier
  // version) that a read just found entitled: read once more at a named
  // head and, where that agrees, date the pass by it. From then on a loss
  // of it can be tested. Best effort: a read that fails or disagrees leaves
  // the pass as it was, for the next time it is seen.
  // Returns whether the pass was dated.
  async function dateOnSight(record: PassRecord, account: Address): Promise<boolean> {
    if (typeof chain!.blockNumber !== "function" || record.lastIssuedTo === null || record.dark || datedAt(record) !== undefined) return false;
    try {
      const at = await entitledAtHead(record.tokenId, account);
      if (at?.entitled) await heldAt(record, at.block);
    } catch {
      // Left to the next sight.
    }
    return datedAt(record) !== undefined;
  }

  // Acting on a loss costs the holder something a refusal does not: a retired
  // card has to be added again, and a dark one tells their lock screen. A
  // node that lags answers from the past, and it answers the same thing
  // however many times it is asked, so asking twice proves nothing. What a
  // lagging node cannot do is name a block it has not reached. So the loss
  // is read at a named block, and acted on only when that block is at or
  // after the block the pass was issued at: the account held then, does not
  // hold at a later block, so the loss happened. A read from before the
  // issuance, or one the node cannot answer, changes nothing and is tried
  // again on the next request; the refusal of the request itself is not
  // affected, it stays at `latest`. What this does not cover is a
  // reorganization that drops the block the loss was read at.
  //
  // A reader that cannot name a block cannot be tested this way: it is asked
  // a second time, which is weaker (see below).
  //
  // A pass with no block (issued by a version that did not date passes, or
  // dated by one whose block was not a read's) has nothing to test a loss
  // against: a node behind its issuance and a real loss read the same. So no
  // read takes it, under either binding and on every path: a refused
  // request, a holdings check, a PassUpdate. Its requests stay refused by
  // the fresh read all the same. It is dated by its holder's next claim, or
  // the next time one of those paths finds the account entitled (see
  // dateOnSight), and tested from then on. An ERC-721 transfer or burn log
  // and another account's claim act on it as before. Under ERC-1155 a
  // transfer log only brings the read about, so there the block of the log
  // is kept on the record and stands in for the missing date until the pass
  // has one (see lossFloor and reportAt).
  //
  // The record is read again before acting, since another request may have
  // acted meanwhile. Returns what was done, or null when nothing was.
  //
  // One at a time per pass within this process, so two requests that find
  // the same loss together act on it once. Across instances there is no
  // compare and set on a record: two of them can both act, which costs a
  // second push and nothing else.
  //
  // Both bindings. Under ERC-721 the same read can find that the token no
  // longer exists (a burn nobody reported, or a node that has not reached
  // the mint): that is tested the same way, and the pass is voided.
  const losing = new Map<string, Promise<unknown>>();
  async function loseIfVerified(record: PassRecord, account: Address): Promise<"retired" | "dark" | "burned" | null> {
    const key = passRecordKey(record);
    const turn = (losing.get(key) ?? Promise.resolve()).then(
      async () => {
        const t = token(record.tokenId);
        let burned = false;
        let head: bigint | undefined;
        if (typeof chain!.blockNumber === "function") {
          const dated = lossFloor(record);
          if (dated === undefined) return null;
          head = await chain!.blockNumber!();
          if (head < dated) return null;
          if (!is1155 && (await chain!.ownerOf(t, head)) === null) burned = true;
          else if ((await checkEntitlement(entitlement, { token: t, account, action: ACQUIRE_ACTION, reader: chain!, now: now(), blockNumber: head })).entitled) return null;
        } else if (!is1155 && (await chain!.ownerOf(t)) === null) {
          burned = true;
        } else if ((await internals.entitled(record.tokenId, account, ACQUIRE_ACTION)).entitled) {
          // No block to test against: a second read is all there is. It
          // catches one stray answer from a provider that spreads calls over
          // several nodes, and nothing from a node that lags on every call.
          return null;
        }
        const current = await stores.passes.get(key);
        if (!current || current.lastIssuedTo === null || current.dark || current.serial !== record.serial) return null;
        // The record in hand was read before these awaits. The holder may
        // have claimed again meanwhile, through a node ahead of the one that
        // answered here: the loss is tested against the date as it is now.
        if (head !== undefined) {
          const now = lossFloor(current);
          if (now === undefined || head < now) return null;
        }
        if (burned) {
          await burnRecord(current);
          return "burned";
        }
        return lose(current);
      },
    );
    const settled = turn.catch(() => undefined);
    losing.set(key, settled);
    void settled.then(() => {
      if (losing.get(key) === settled) losing.delete(key);
    });
    return turn;
  }

  // A dark pass whose account holds again: the same card, live. `block` is
  // the block the account was read as holding at, absent when the reader
  // cannot name one. It is a new issuance as far as an older transfer log is
  // concerned: a log from before it, delivered late, must not be held
  // against the pass that came back.
  async function revive(record: PassRecord, block: bigint | undefined): Promise<void> {
    delete record.dark;
    record.updatedAt = Math.max(nowSeconds(), record.updatedAt);
    dateIssuance(record, record.lastIssuedTo ? block : undefined);
    await stores.passes.put(record);
    if (record.lastIssuedTo) await notify(record, record.lastIssuedTo, false, "revive");
  }

  // Bring a dark pass back on a read taken at a named head, which dates it
  // (as a claim is dated, see admitAtHead). Where that read does not say
  // entitled the pass stays dark and the next check tries again. Throws
  // when the read could not be taken. Returns whether the pass came back.
  async function reviveIfHeld(record: PassRecord): Promise<boolean> {
    if (!record.lastIssuedTo) return false;
    const at = await entitledAtHead(record.tokenId, record.lastIssuedTo);
    if (at && !at.entitled) return false;
    await revive(record, at?.block);
    return true;
  }

  async function checkHoldings(
    tokenId: string | number | bigint,
    opts: { accounts?: string[]; blockNumber?: bigint; refresh?: boolean } = {},
  ): Promise<HoldingsSummary> {
    if (!is1155) throw new IssuerError("invalid_request", 'checkHoldings serves standard "erc1155" only');
    let id: string;
    try {
      id = normalizeTokenId(tokenId);
    } catch {
      throw new IssuerError("invalid_request", `invalid token id: ${String(tokenId)}`);
    }
    const named = opts.accounts?.filter((a) => typeof a === "string" && isAddress(a, { strict: false })).map((a) => getAddress(a));
    // A block says something about the accounts of one transfer. Read for
    // every issued account it would retire each one that had not yet
    // acquired its units at that block.
    if (opts.blockNumber !== undefined && !named) {
      throw new IssuerError("invalid_request", "checkHoldings takes blockNumber only together with the accounts of that transfer");
    }
    // Named accounts are looked up by their own record, never through the
    // issued list: a transfer that names an account finds its pass even if
    // the list has lost it.
    const wanted = named ? [...new Map(named.map((a) => [a.toLowerCase(), a])).values()] : await stores.passes.accounts!(id);
    const summary: HoldingsSummary = { checked: 0, retired: [], dark: [], revived: [], urlsRetired: [], dated: [] };
    const failed: Address[] = [];
    for (const account of wanted) {
      const record = await stores.passes.get(keyOf(id, account));
      // Never issued, or retired since: no pass of this account is out.
      if (!record || record.lastIssuedTo === null) continue;
      summary.checked++;
      if (opts.blockNumber !== undefined) await reportAt(record, opts.blockNumber);
      let holds: boolean;
      let heldAtBlock = true;
      try {
        holds = (await internals.entitled(id, account, ACQUIRE_ACTION)).entitled;
        // The fresh read cannot see a balance that left and came back
        // between two reads, so the block of the transfer that was reported
        // is read as well. It is skipped for a pass issued after that
        // block: the account was read as holding after whatever the log
        // reports, and only then got its URLs. Without that, a log
        // delivered late (a catch-up job, a redelivered webhook) retires
        // the pass an account claimed after its unit came back.
        const issuedAfter = opts.blockNumber !== undefined && issuedBlock(record) !== undefined && issuedBlock(record)! > opts.blockNumber;
        if (holds && opts.blockNumber !== undefined && !issuedAfter && !record.dark) {
          heldAtBlock = (
            await checkEntitlement(entitlement, { token: token(id), account, action: ACQUIRE_ACTION, reader: chain!, now: now(), blockNumber: opts.blockNumber })
          ).entitled;
        }
      } catch (error) {
        onError(error, { operation: "holdings:read", tokenId: id });
        failed.push(account);
        continue;
      }
      const retire = config.lostEntitlement === "retire";
      if (record.dark && retire) {
        // A pass that went dark under an issuer with no capability links,
        // now served by one that has them: it does not come back with links
        // on the same card. Holding or not, the account's next claim is a
        // first claim.
        await rotateRecord(record, "transfer", null);
        summary.retired.push(account);
      } else if (!holds) {
        if (record.dark) continue;
        let did: "retired" | "dark" | "burned" | null;
        try {
          did = await loseIfVerified(record, account);
        } catch (error) {
          onError(error, { operation: "holdings:read", tokenId: id });
          failed.push(account);
          continue;
        }
        if (did === "retired" || did === "dark") summary[did].push(account);
      } else if (record.dark) {
        let back: boolean;
        try {
          back = await reviveIfHeld(record);
        } catch (error) {
          onError(error, { operation: "holdings:read", tokenId: id });
          failed.push(account);
          continue;
        }
        if (back) summary.revived.push(account);
      } else if (!heldAtBlock) {
        // Holds now, did not at the block of the transfer.
        if (retire) {
          await rotateRecord(record, "transfer", null);
          summary.retired.push(account);
        } else {
          // The card comes back anyway, but the acquisition URLs are
          // possession proofs and the possession lapsed.
          await replaceDownloads(record);
          summary.urlsRetired.push(account);
        }
      } else {
        if (await dateOnSight(record, account)) summary.dated.push(account);
        if (opts.refresh) {
          // A transfer changed this account's balance and it still holds:
          // the pass may show the balance, so it is told. Only this field,
          // on the stored record: the one in hand was read before awaits.
          const stored = await touch(keyOf(id, account), (s) => s.serial === record.serial && s.generation === record.generation && s.lastIssuedTo !== null);
          if (stored) await refresh(stored, account);
        }
      }
    }
    if (failed.length > 0) {
      throw new IssuerError("read_failed", `the fresh entitlement read could not be taken for ${failed.join(", ")} on id ${id}; nothing changed for them`);
    }
    return summary;
  }

  // ERC-721: bring a token's pass up to date after a signal. A fresh read
  // first: a burn emits PassUpdate too, and a transfer no watcher has seen
  // yet must not push the new owner's state to the previous holder's pass.
  // "failed" when a read could not be taken (reported through onError):
  // nothing was rendered. `owed`: this is the update a signal was put off
  // to (see `owe` and `sendOwed`); that signal moved `updatedAt`.
  async function refreshToken(id: string, owed?: OwedTry): Promise<"none" | "updated" | "failed" | "burned" | "rotated"> {
    // updatedAt SHOULD change whenever PassUpdate is emitted for the token.
    let record = owed ? await stores.passes.get(id) : await touch(id);
    if (!record) return "none";
    // A migrated 0.2.x record is settled first (old serial superseded,
    // new serial minted), so the fresh content below goes to the new
    // pass and never to a pass that still shows dead links.
    record = await settle(record);
    const holder = record.lastIssuedTo;
    if (!holder) return "updated";
    let owner: Address | null;
    let stillEntitled: boolean;
    try {
      owner = await chain!.ownerOf(token(id));
      stillEntitled = owner !== null && (await internals.entitled(id, holder, ACQUIRE_ACTION)).entitled;
    } catch (error) {
      onError(error, { operation: "update:read", tokenId: id });
      return "failed";
    }
    if (owner === null || !stillEntitled) {
      // One read does not take a pass away (see loseIfVerified). Where
      // the loss is not borne out nothing is pushed either: content is
      // never sent to an account a read just found not entitled.
      let did: "retired" | "dark" | "burned" | null;
      try {
        did = await loseIfVerified(record, holder);
      } catch (error) {
        onError(error, { operation: "update:read", tokenId: id });
        return "failed";
      }
      return did === "burned" ? "burned" : did ? "rotated" : "updated";
    }
    await dateOnSight(record, holder);
    await refresh(record, holder, owed);
    return "updated";
  }

  // ERC-1155: bring one account's pass up to date. A fresh read first, so
  // content is never pushed to an account that no longer holds. Throws when
  // the read could not be taken. `owed`: as for refreshToken.
  async function refreshAccount(id: string, account: Address, owed?: OwedTry): Promise<"none" | "updated" | "lost"> {
    const issued = (stored: PassRecord) => stored.lastIssuedTo !== null;
    const mine = owed ? await stores.passes.get(keyOf(id, account)) : await touch(keyOf(id, account), issued);
    if (!mine || !issued(mine)) return "none";
    const holds = (await internals.entitled(id, account, ACQUIRE_ACTION)).entitled;
    const retire = config.lostEntitlement === "retire";
    if (mine.dark && retire) {
      await rotateRecord(mine, "transfer", null);
      return "lost";
    }
    if (!holds) {
      if (mine.dark) return "updated";
      // The same test as a holdings check: one read does not take a pass
      // away, here least of all, where one node answers for every holder.
      return (await loseIfVerified(mine, account)) ? "lost" : "updated";
    }
    if (mine.dark) await reviveIfHeld(mine);
    else {
      await dateOnSight(mine, account);
      await refresh(mine, account, owed);
    }
    return "updated";
  }

  const internals: IssuerInternals = {
    config,
    stores,
    providers,
    now,
    onError,
    token,
    challengeUri: (tokenId, action) => challengeUri(tokenId, action),
    linkUrl,

    async issueChallenge(input) {
      let tokenId: string;
      try {
        tokenId = normalizeTokenId(input.tokenId);
      } catch {
        throw new IssuerError("invalid_request", `invalid token id: ${String(input.tokenId)}`);
      }
      if (typeof input.account !== "string" || !isAddress(input.account, { strict: false })) {
        throw new IssuerError("invalid_request", "address must be a valid account address");
      }
      const action = input.action ?? ACQUIRE_ACTION;
      if (action !== ACQUIRE_ACTION && action !== ROTATE_ACTION && !Object.hasOwn(config.actions, action)) {
        throw new IssuerError("unknown_action", `unknown action: ${action}`);
      }
      const account = getAddress(input.account);
      // Because the nonce is single-use, every request issues a fresh one.
      const nonce = generateNonce();
      const issuedAt = new Date(now());
      const expirationTime = new Date(issuedAt.getTime() + config.challengeTtlSeconds * 1000);
      await stores.nonces.issue(nonce, { account, tokenId, action, expiresAt: expirationTime.getTime() }, config.nonceTtlSeconds);
      const message = buildChallenge({
        domain: config.domain,
        uri: config.uri,
        account,
        token: token(tokenId),
        action,
        nonce,
        issuedAt,
        expirationTime,
      });
      return { message, nonce, issuedAt: issuedAt.toISOString(), expiresAt: expirationTime.toISOString() };
    },

    authorize: (input) => runFloor(input, { config, nonces: stores.nonces, verifier, chain, entitlement, now, readAtHead: admitAtHead }),

    entitled: (tokenId, account, action) =>
      checkEntitlement(entitlement, { token: token(tokenId), account, action, reader: chain, now: now() }),

    ownerOf: (tokenId) => chain.ownerOf(token(tokenId)),

    async ownerAtHead(tokenId) {
      if (typeof chain.blockNumber !== "function") return { owner: await chain.ownerOf(token(tokenId)) };
      const block = await chain.blockNumber();
      return { owner: await chain.ownerOf(token(tokenId), block), block };
    },

    // Gated acquisition: "Acquisition by a proven account that is not the
    // account the implementation last issued passes to is that account's
    // first claim: acquisition URLs MUST rotate before the manifest is
    // returned." The very first issuance only records the account: no earlier
    // holder has URLs to retire.
    async recordIssuance(tokenId, account, block) {
      if (is1155) {
        // One record per id and account, so a claim never touches another
        // holder's pass. The prover was just read as entitled. A record
        // with nobody issued (new, or retired since) makes this a first
        // claim: the links it holds were minted at creation or at the
        // retirement and nobody has seen them. A dark pass comes back.
        let mine = await loadOrCreate(tokenId, account);
        if (mine.lastIssuedTo !== null && !mine.dark) {
          await heldAt(mine, block);
          return mine;
        }
        // A dark pass under an issuer that now has capability links does
        // not come back on the same card: retire it, then a first claim.
        if (mine.dark && config.lostEntitlement === "retire") mine = await rotateRecord(mine, "transfer", null);
        const wasDark = mine.dark === true && mine.lastIssuedTo !== null;
        mine.lastIssuedTo = account;
        // Dated by the block the claim was admitted at (see admitAtHead).
        if (wasDark) await revive(mine, block);
        else {
          delete mine.dark;
          dateIssuance(mine, block);
          await stores.passes.put(mine);
        }
        return mine;
      }
      const record = await loadOrCreate(tokenId);
      if (record.lastIssuedTo === null) {
        record.lastIssuedTo = account;
        // Dated by the block the claim was admitted at (see admitAtHead).
        dateIssuance(record, block);
        await stores.passes.put(record);
        return record;
      }
      if (isAddressEqual(record.lastIssuedTo, account)) {
        await heldAt(record, block);
        return record;
      }
      // Another account's claim can take this pass (below), so it is held to
      // the same test as every other loss: the claimer's block must not be
      // behind the block the pass is dated with. A seller who claims through
      // a node that has not seen the sale is admitted at that node's head,
      // where the buyer does not hold yet; that says nothing about a pass
      // the buyer claimed after it.
      // An earlier version's block has no mark and is not what a loss is
      // tested against, but it is a head the issuer had seen when it issued
      // the pass, so a claim read below it is behind that issuance all the
      // same.
      const dated = datedAt(record) ?? unmarkedBlock(record);
      if (block !== undefined && dated !== undefined && block < dated) {
        // Transient on a live chain: the next try names a later head. It
        // does not pass by itself where the chain was reset under a kept
        // store (a dev chain restarted, a testnet wiped): the pass records
        // of the old chain have to go too.
        const message = `the claim was read at block ${block}, behind block ${dated} that the current pass is dated with; try again (if this chain was reset, its pass records must be reset with it)`;
        onError(new Error(message), { operation: "claim:behind", tokenId });
        throw new IssuerError("read_failed", message);
      }
      // Under an additive policy (delegation) the holder of record may still
      // be entitled: then this is not a new holder, just another entitled
      // account, and it shares the holder's pass rather than voiding it. The
      // pass stays issued to the holder of record, so its links keep acting
      // on that account's entitlement. Only when the holder of record is no
      // longer entitled (a sale, an exclusive rental) is this a first claim.
      // Read at the block the claimer was admitted at, where there is one,
      // so both accounts are judged by one state of the chain.
      let previousStillEntitled: boolean;
      try {
        // Tried again like the admitting read: the nonce is spent, and a
        // node that lacks the block it was just asked about a moment ago
        // usually has it on the next try.
        const holder = record.lastIssuedTo;
        previousStillEntitled = (
          await tryRead(() =>
            checkEntitlement(entitlement, {
              token: token(tokenId),
              account: holder,
              action: ACQUIRE_ACTION,
              reader: chain,
              now: now(),
              ...(block === undefined ? {} : { blockNumber: block }),
            }),
          )
        ).entitled;
      } catch {
        throw new IssuerError("read_failed", "the fresh entitlement read of the previous holder could not be taken");
      }
      if (previousStillEntitled) return record;
      return rotateRecord(record, "claim", account, block);
    },

    async holderOf(tokenId, account) {
      return (await stores.passes.get(keyOf(tokenId, account)))?.lastIssuedTo ?? null;
    },

    // ERC-1155: the prover's own record and no other holder's.
    async rotateOnRequest(tokenId, account) {
      return rotateRecord(await loadOrCreate(tokenId, account), "owner_request", null);
    },

    async buildManifest(record, owner) {
      const content = await renderForRequest(record, owner);
      const ctx: PassContext = { token: token(record.tokenId), owner, content };
      const entries = await Promise.all(
        providers.map(
          async (p) => [p.format, isFileProvider(p) ? downloadUrl(await keyring.token(record.downloads[p.format]!)) : await p.acquisitionUrl(ctx)] as const,
        ),
      );
      return createManifest(Object.fromEntries(entries) as PassManifest["formats"], record.updatedAt, manifestIssuer ? { issuer: manifestIssuer } : {});
    },

    renderContent: (record, owner, superseded) => (superseded ? renderContent(record, owner, superseded) : renderForRequest(record, owner)),

    // A link resolves only while the pass record still lists it as current:
    // rotation rewrites the record first, so a rotated link is dead even if
    // its store entry lingers.
    // The presented token is hashed before lookup; the raw token is never
    // compared against anything stored. The record's current seed must
    // derive to the presented token, so a binding left behind by a racing
    // rotation resolves to nothing.
    async resolveLink(linkToken, kind) {
      if (!isLinkTokenShape(linkToken)) return null;
      const binding = await stores.links.get(await linkDigest(linkToken));
      if (!binding || binding.kind !== kind) return null;
      const record = await stores.passes.get(passKeyFor(binding.tokenId, binding.account));
      if (!record) return null;
      const seed = kind === "action" ? record.links[binding.name] : record.downloads[binding.name];
      if (!seed) return null;
      return (await keyring.token(seed)) === linkToken ? { binding, record } : null;
    },

    async linkSubject(record, action) {
      const seed = record.links[action];
      const holder = record.lastIssuedTo;
      if (!seed || record.linkSubjects?.[action] === undefined || holder === null) return { state: "ended" };
      const { untold, stale } = await syncSubjects(record, holder);
      if (untold.includes(action)) return { state: "unknown" };
      // Still the link that was presented: its subject is the open one.
      if (stale || record.links[action] !== seed) return { state: "ended" };
      return { state: "current", subject: record.linkSubjects![action]! };
    },

    async notifyAction(tokenId, account) {
      if (!is1155) {
        await internals.onPassUpdate(tokenId);
        return;
      }
      // One holder's action concerns that holder's pass. Every other pass
      // of the id is left alone: no read, no push.
      await refreshAccount(normalizeTokenId(tokenId), account);
    },
    async settled(record) {
      if (!is1155) return true;
      const current = await stores.passes.get(passRecordKey(record));
      if (!current || current.lastIssuedTo === null || current.serial !== record.serial) return false;
      if (!current.dark) return true;
      // The pass went dark while this request was rendering it live, and
      // the provider may have stored that live content. Say dark again, so
      // the last thing a provider holds for the serial is the dark pass.
      try {
        await notify(current, current.lastIssuedTo, false, "dark");
      } catch (error) {
        onError(error, { operation: "holdings:lost", tokenId: record.tokenId });
      }
      return false;
    },
    async lost(record) {
      if (record.lastIssuedTo === null || record.dark) return;
      // A pass with no block to test against is not taken by a refused
      // request, under either binding (see loseIfVerified).
      try {
        await loseIfVerified(record, record.lastIssuedTo);
      } catch (error) {
        onError(error, { operation: "holdings:lost", tokenId: record.tokenId });
      }
    },
    async onPassUpdate(fromTokenId, toTokenId) {
      let from: bigint;
      let to: bigint;
      try {
        from = BigInt(normalizeTokenId(fromTokenId));
        to = toTokenId === undefined ? from : BigInt(normalizeTokenId(toTokenId));
      } catch {
        throw new IssuerError("invalid_request", "invalid token id in pass update");
      }
      if (to < from) throw new IssuerError("invalid_request", "BatchPassUpdate range is inverted: toTokenId < fromTokenId");
      let ids: string[];
      // The range is inclusive of both ends.
      if (to - from + 1n <= BigInt(config.maxBatchRange)) {
        ids = [];
        for (let i = from; i <= to; i++) ids.push(i.toString());
      } else if (stores.passes.tokenIds) {
        ids = (await stores.passes.tokenIds()).filter((id) => {
          const n = BigInt(id);
          return n >= from && n <= to;
        });
      } else {
        throw new IssuerError(
          "invalid_request",
          `BatchPassUpdate range of ${to - from + 1n} ids exceeds maxBatchRange (${config.maxBatchRange}) and the pass store has no tokenIds() index`,
        );
      }
      const summary: PassUpdateSummary = { updated: 0, burned: [], rotated: [] };
      const failed: string[] = [];
      for (const id of ids) {
        if (is1155) {
          // PassUpdate(id) concerns every pass issued for the id: one per
          // account this issuer issued to. Each gets its own fresh read
          // first, so content is never pushed to an account that no longer
          // holds.
          for (const account of await stores.passes.accounts!(id)) {
            let outcome: "none" | "updated" | "lost";
            try {
              outcome = await refreshAccount(id, account);
            } catch (error) {
              onError(error, { operation: "update:read", tokenId: id });
              failed.push(`${id}:${account}`);
              summary.updated++;
              continue;
            }
            if (outcome === "none") continue;
            summary.updated++;
            if (outcome === "lost") summary.rotated.push(`${id}:${account}`);
          }
          continue;
        }
        const outcome = await refreshToken(id);
        if (outcome === "none") continue;
        summary.updated++;
        if (outcome === "failed") failed.push(id);
        else if (outcome === "burned") summary.burned.push(id);
        else if (outcome === "rotated") summary.rotated.push(id);
      }
      if (failed.length > 0) {
        throw new IssuerError(
          "read_failed",
          `the fresh ${is1155 ? "entitlement" : "ownerOf"} read could not be taken for token(s) ${failed.join(", ")}; nothing was rendered for them`,
        );
      }
      return summary;
    },
  };

  const route = createRouter(internals);

  return {
    config,
    stores,
    chain,
    route,
    async handler(request) {
      return (await route(request)) ?? new Response(JSON.stringify({ error: "unknown_capability" }), { status: 404, headers: { "Content-Type": "application/json" } });
    },
    passUri,
    challengeUri,
    issueChallenge: internals.issueChallenge,
    authorize: internals.authorize,
    async rotate(tokenId, account) {
      const id = normalizeTokenId(tokenId);
      if (is1155) {
        const accounts = account === undefined ? await stores.passes.accounts!(id) : [getAddress(account)];
        for (const a of accounts) {
          const mine = await stores.passes.get(keyOf(id, a));
          if (mine) await rotateRecord(mine, "owner_request", null);
        }
        return;
      }
      const record = await stores.passes.get(id);
      if (!record) return;
      await rotateRecord(record, "owner_request", null);
    },
    async onTransfer(tokenId, from, to, blockNumber) {
      const id = normalizeTokenId(tokenId);
      if (is1155) {
        const s = await checkHoldings(id, { accounts: [from, to], refresh: true, ...(blockNumber === undefined ? {} : { blockNumber }) });
        return s.retired.length + s.dark.length + s.revived.length + s.urlsRetired.length > 0;
      }
      const record = await stores.passes.get(id);
      // Nothing was ever issued for this token: no URL to retire.
      if (!record) return false;
      // A log from the block the pass is dated with, or an earlier one, says
      // nothing about this pass: its account was read as entitled at that
      // block, after whatever the log reports, and only then got its URLs.
      // Without this a log delivered late (a catch-up job, a redelivered
      // webhook) retires the pass of a seller who bought back and claimed,
      // or voids the pass of a token that was burned and minted again. The
      // read is the state at the end of its block, so a log of the same
      // block is behind it too.
      const issued = issuedBlock(record);
      if (blockNumber !== undefined && record.lastIssuedTo !== null && issued !== undefined && blockNumber <= issued) return false;
      // A transfer to the zero address is a burn.
      if (isAddress(to, { strict: false }) && isAddressEqual(to as Address, zeroAddress)) {
        await burnRecord(record);
        return true;
      }
      // Already issued to the recipient (the buyer's first claim beat the
      // indexer, or a self transfer): its links are the new owner's already.
      if (record.lastIssuedTo && isAddress(to, { strict: false }) && isAddressEqual(record.lastIssuedTo, to as Address)) return false;
      await rotateRecord(record, "transfer", null);
      return true;
    },
    onPassUpdate: internals.onPassUpdate,
    sendOwed,
    updatesSettled,
    checkHoldings,
    async capabilityLinksFor(tokenId, account) {
      if (is1155 && !account) throw new IssuerError("invalid_request", "capabilityLinksFor needs the account under the ERC-1155 binding");
      let record = await stores.passes.get(keyOf(normalizeTokenId(tokenId), account));
      if (record) record = await settle(record);
      if (!record) return {};
      const untold = record.lastIssuedTo !== null && !record.dark ? (await syncSubjects(record, record.lastIssuedTo)).untold : [];
      const links = await linkUrls(record);
      for (const action of untold) delete links[action];
      return links;
    },
  };
}
