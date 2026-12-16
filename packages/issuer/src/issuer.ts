import { getAddress, isAddress, isAddressEqual, zeroAddress, type Address, type Hex } from "viem";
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
import { LinkKeyring, ephemeralLinkSecret, isLinkTokenShape, linkDigest, newLinkSeed, newMarkId, newSerial } from "./capability.js";
import { publicClientChainReader, type ChainReader, type ReadBlockTag, type ReadContractClient } from "./chain.js";
import { ownersLost, sameController, type AccountControl, type ContractAccountsConfig } from "./controller.js";
import { IssuerConfigError, isKnownMainnet, resolveConfig, resolveEnvironment, type IssuerConfig, type ResolvedIssuerConfig } from "./config.js";
import { checkEntitlement, minimumBalance, ownerOnly, type EntitlementPolicy, type EntitlementResult } from "./entitlement.js";
import { IssuerError } from "./errors.js";
import { createRouter } from "./http.js";
import { sha256Hex } from "./repeat.js";
import { eoaSignatureVerifier, publicClientSignatureVerifier, type SignatureVerifier, type VerifyMessageClient } from "./signature.js";
import { memoryStores, passKeyFor, passRecordKey, type IssuerStores, type LinkBinding, type PassRecord, type PassStore } from "./stores.js";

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
  /// Contract accounts whose controller can change while the account goes
  ///  on holding the token (an ERC-6551 token bound account whose bound
  ///  token is sold, a multi-owner account whose owners are swapped). Off by
  ///  default. See `ContractAccountsConfig`.
  contractAccounts?: ContractAccountsConfig;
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
  ///  ERC-721: the log's `blockNumber` is kept on the retired record as
  ///  given (from 0.9.0), and with a reader that names its head a claim
  ///  read before it is a failed read. Pass this chain's own block: one the
  ///  chain has not reached keeps every claim on the token a failed read
  ///  until the chain reaches it.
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
  ///  is marked in the store (`PassStore.owe`) before this returns, so its
  ///  update does not depend on this process. The fresh read is taken for
  ///  every signal all the same, so a burn or an unobserved transfer is
  ///  acted on at once.
  onPassUpdate(fromTokenId: string | number | bigint, toTokenId?: string | number | bigint): Promise<PassUpdateSummary>;
  /// The sweep. Make every update that is owed and due, on this store,
  ///  whichever process left it: a function that was stopped, an instance
  ///  that was restarted in the middle of an update. Call it from a cron on
  ///  a host with no long-running process, and once at start on one that
  ///  has: there this process's own timers make the updates it puts off,
  ///  and the sweep makes the ones left by another process (the one before
  ///  it; with more than one instance, or one that can stop without another
  ///  starting, sweep every few minutes too). One pass at a time, each with
  ///  its fresh read first, from another pass each run, and never before a
  ///  pass's interval has ended, so calling it often costs one read of the
  ///  owed ledger. A pass whose call on the store fails is reported through
  ///  `onError`, counted as left and tried again by this process, and the
  ///  sweep goes on to the next. Resolves to `{ made: 0, left: 0 }` where no
  ///  rate is kept (`updateRate: false`, or a pass store without the
  ///  ledger).
  sendOwed(): Promise<OwedSummary>;
  /// Resolves when this process has no timer left for a signal it put off:
  ///  each such update has been made, or was found made already, or could
  ///  not be made (which goes to `onError`, and the pass stays owed in the
  ///  store). It waits for one try at each, not for the tries after one
  ///  that failed: at most one interval, and a read, a render and a push at
  ///  their limit. A timer does not keep a process alive; awaiting this
  ///  does. For a script that should not exit with an update still to make,
  ///  and for a serverless function that wants the update out before it
  ///  stops and not at the next sweep (`after(() => issuer.updatesSettled())`).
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
  ///  `proof`: set for a claim admitted on a verified proof (the gated
  ///  manifest), with whether the account's own key signed it. Absent in the
  ///  public configuration, where no account proves anything.
  recordIssuance(tokenId: string, account: Address, block?: bigint, proof?: ClaimProof): Promise<PassRecord>;
  /// `account` (the prover) selects the record under the ERC-1155 binding
  ///  and is ignored for ERC-721.
  ///  `block`: the block the request's proof was admitted at. A request
  ///  read behind the block the pass is dated with is refused (read_failed)
  ///  and rotates nothing: a seller answered by a node that has not reached
  ///  the sale must not supersede the pass the buyer claimed after it.
  ///  The same for a pass that is issued to no one after a retirement, or is
  ///  dark, and the block kept for it (`PassRecord.lost`), with `ownKey`
  ///  (the proof was signed by the account's own key) as for a claim.
  ///  Rotation retires the holder's links, so the prover has to be the
  ///  holder of record or entitled to acquire right now, and that is judged
  ///  on the record the rotation is written over: an account that was the
  ///  holder of record when its request came in, and is not when it rotates,
  ///  is read once more. `acquires`: the caller has just read the prover as
  ///  entitled to acquire. THROWS `not_owner` where it is neither.
  rotateOnRequest(tokenId: string, account?: Address, block?: bigint, ownKey?: boolean, acquires?: boolean): Promise<PassRecord>;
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
  ///  no longer exists. Never throws. Returns what the request is answered:
  ///  `read_failed` where the head named for the loss is before the block
  ///  the pass is dated with. The issuer can then tell that the read it was
  ///  answered is of an earlier state of the chain than one it holds, which
  ///  is no verdict on the account. `not_owner` otherwise, also where
  ///  nothing can be compared (a pass with no block, a reader that names no
  ///  head).
  lost(record: PassRecord): Promise<"not_owner" | "read_failed">;
  /// What the fresh read behind a verified proof says about the pass, on
  ///  every signed route and whichever account the proof is from. Gated
  ///  acquisition: "a read that finds an account in the set no longer
  ///  entitled to the pass is an observation", and the sentence does not ask
  ///  who asked. `read`: the proven account, whether its read found it
  ///  entitled to `action`, the block of that read where it was taken at a
  ///  named head (a claim, a rotation request), and whether its own key
  ///  signed.
  ///
  ///  Resolves to `read_failed` where the request rests on a read from before
  ///  a block the issuer holds for the pass, or cannot be placed after it:
  ///  the request is then answered 503 whatever the read found, and nothing
  ///  is issued, rotated or run on it. Nothing is taken on that read either,
  ///  except where the request's own read at the head retired the pass and
  ///  found the refused account entitled in the holder's place at a later
  ///  block (a claim or a rotation request): that retirement stands, and the
  ///  refusal is 503. To `retired` where a pass was
  ///  retired, voided or taken dark here. To null otherwise: the request is
  ///  answered as its own read says. Never throws.
  observe(tokenId: string, read: { account: Address; entitled: boolean; action: string; block?: bigint; ownKey?: boolean }): Promise<"read_failed" | "retired" | null>;
  /// With `contractAccounts.readController`: read who controls the account
  ///  the record's pass is issued to, and say whether that still is the
  ///  controller its URLs were issued under. `key` names what was read, for
  ///  the repeat key of the request. Without the option, or for a record
  ///  issued to nobody: unchanged, and no read. THROWS when the controller
  ///  could not be read: the request is then a failed read (503), never a
  ///  verdict.
  controllerCheck(record: PassRecord): Promise<{ changed: boolean; key: string }>;
  /// `controllerCheck` found another controller on a request on a
  ///  capability URL: the issuer has observed the change, and retires the
  ///  pass now if a read at a named block bears it out (see
  ///  loseControlIfVerified). Returns what the request is answered:
  ///  `read_failed` where the read turned out to be of an earlier state than
  ///  the pass, or could not be taken again; `control_changed` otherwise,
  ///  whether the pass was retired or the read could not be placed and
  ///  nothing was (the account's next claim then acts on the loss). Never
  ///  throws. `retired`: this very call retired the pass, and the record it
  ///  wrote (its key, and its generation, which any later retirement moves
  ///  on).
  controllerLost(record: PassRecord): Promise<{ code: "control_changed" | "read_failed"; retired?: { key: string; generation: number } }>;
  /// With `capability.relayer`: whether a configured relayer address is the
  ///  owner of the token or approved for it, read now. `holder` is the
  ///  account the link acts for. Null when none is, and without the option
  ///  (no read). THROWS when a read could not be taken.
  relayerAuthority(tokenId: string, holder: Address): Promise<{ relayer: Address; as: "owner" | "approved" | "approved_for_all" } | null>;
  /// After rendering a pass for a request: whether what was rendered is still
  ///  the pass. "replaced" when it was rotated or retired meanwhile, so that
  ///  its links are dead. "dark" (ERC-1155) when it went dark; the provider is
  ///  then told the dark pass again.
  ///  `link`: the request came in on this link or acquisition URL of the
  ///  record. "replaced" also where the pass is the same card and that one
  ///  link is gone (its subject closed, its URLs were replaced), so that a
  ///  route can look its URL up once more in the step that acts.
  settled(record: PassRecord, link?: { kind: LinkBinding["kind"]; name: string }): Promise<"live" | "replaced" | "dark">;
}

type RotationReason = "transfer" | "claim" | "owner_request";

/// A record was written by another request since it was read here. Whoever
///  meets it looks again (see lookAgain); one that gets out is a failed read,
///  503 with Retry-After, and nothing was written.
class RecordChanged extends IssuerError {
  constructor() {
    super("read_failed", "the pass was changed by another request meanwhile; try again");
  }
}

/// The record as it was read, carried by the record in hand (and by a spread of
///  it) and never stored: JSON has no symbols.
const READ: unique symbol = Symbol("the record as it was read");
type InHand = PassRecord & { [READ]?: string };

/// The pass store as the issuer uses it: `put` goes through only over the
///  record the one in hand was made from, and throws `RecordChanged`
///  otherwise. A store with no `replace` is written as it always was.
function writtenOverWhatWasRead(passes: PassStore): PassStore {
  return {
    async get(key) {
      const record: InHand | null = await passes.get(key);
      if (!record) return null;
      const read = passes.replace ? JSON.stringify(record) : undefined;
      if (read !== undefined) record[READ] = read;
      return record;
    },
    async put(record: InHand) {
      const read = record[READ];
      if (!passes.replace || read === undefined) return passes.put(record);
      record.revision = (record.revision ?? 0) + 1;
      // What the store is given is what a later read is compared with.
      const text = JSON.stringify(record);
      if (!(await passes.replace(JSON.parse(text) as PassRecord, JSON.parse(read) as PassRecord))) throw new RecordChanged();
      record[READ] = text;
    },
    ...(passes.create
      ? {
          async create(record: InHand) {
            const text = JSON.stringify(record);
            if (!(await passes.create!(JSON.parse(text) as PassRecord))) return false;
            if (passes.replace) record[READ] = text;
            return true;
          },
        }
      : {}),
    ...(passes.owe ? { owe: (key, mark) => passes.owe!(key, mark) } : {}),
    ...(passes.owedMarks ? { owedMarks: (key) => passes.owedMarks!(key) } : {}),
    ...(passes.settleOwed ? { settleOwed: (key, marks) => passes.settleOwed!(key, marks) } : {}),
    ...(passes.owed ? { owed: () => passes.owed!() } : {}),
    ...(passes.tokenIds ? { tokenIds: () => passes.tokenIds!() } : {}),
    ...(passes.accounts ? { accounts: (tokenId) => passes.accounts!(tokenId) } : {}),
  };
}

/// Run something that reads a record, decides, and writes it back, and run it
///  again from the read where another request wrote the record in between.
const LOOKS = 8;
async function lookAgain<T>(run: () => Promise<T>): Promise<T> {
  for (let look = 1; ; look++) {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof RecordChanged)) throw error;
      // No longer a RecordChanged: whoever called this does not start over.
      if (look >= LOOKS) throw new IssuerError("read_failed", error.message);
      // At once the first time: mostly the other write is through. Then
      // after a moment that differs, so that two do not keep meeting.
      if (look > 1) await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * look));
    }
  }
}

/// The verified proof a claim was admitted on.
export interface ClaimProof {
  ownKey: boolean;
  message: string;
  signature: Hex;
}

const is1155Standard = (config: ResolvedIssuerConfig) => config.standard === "erc1155";

/// A mark of the owed ledger (`PassStore.owe`), read: the card it is for,
///  what it is ("s": an update is owed; "r": an update has the pass's turn),
///  the tries that have failed, and the Unix second before which it does
///  not make the pass due.
interface OwedMark {
  raw: string;
  serial: string;
  kind: "s" | "r";
  tries: number;
  notBefore: number;
}

/// A pass's turn, taken by one update: its own mark, the marks its render
///  answers, the stamp it wrote, and the record as it was stored with it.
interface Turn {
  own: OwedMark;
  answered: OwedMark[];
  stamp: number;
  record: PassRecord;
}

/// The pass an owed update is for, as its timer or the sweep knows it.
type OwedPassRef = Pick<PassRecord, "tokenId" | "account" | "serial">;

/// One try at an update (a signal's, the timer's or the sweep's), which has
///  taken the pass's turn.
interface OwedTry {
  turn: Turn;
  /// Set once the try has come as far as the rate: the fresh read was taken
  ///  and found the pass still held.
  reached?: true;
  /// Set where the read did not come that far within its limit: the turn
  ///  is handed on, and a read that settles after is not rendered.
  cut?: true;
  /// What became of it there. "made": rendered, and pushed or unchanged.
  ///  "none": the card was superseded, retired or taken dark meanwhile.
  ///  "failed": the render or the push failed, and the update is owed
  ///  again, later.
  outcome?: "made" | "none" | "failed";
}

/// What `Issuer.sendOwed` did.
export interface OwedSummary {
  /// Passes whose owed update was made, or that turned out to need none
  ///  (made by another instance, or superseded, since they were listed).
  made: number;
  /// Passes still owed an update after this run: their interval has not
  ///  ended yet, or the back off of a try that failed has not, or the try
  ///  failed again, or a call on the store failed, or another instance has
  ///  the pass's turn (its update is being made, or its time is not up).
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
  // With contract accounts in play, an account with no code yet is not
  // heard unless the issuer says so (see ContractAccountsConfig.counterfactual).
  const contractAccountsSet = options.contractAccounts?.readController !== undefined || options.contractAccounts?.rotateOnReclaim === true;
  const counterfactual = options.contractAccounts?.counterfactual ?? !contractAccountsSet;
  const verifier =
    options.verifier ?? (options.publicClient ? publicClientSignatureVerifier(options.publicClient, { counterfactual }) : eoaSignatureVerifier());
  // On a chain whose viem definition verifies signatures its own way, the
  // account a requester names is asked by viem or by that verifier, with a
  // `to`, and viem then follows ERC-3668 off-chain lookups unless the client
  // says otherwise: a requester's contract could make this server fetch a
  // URL of its choosing.
  const viemClient = options.publicClient as { chain?: { verifyHash?: unknown }; ccipRead?: unknown } | undefined;
  if (!options.verifier && viemClient?.chain?.verifyHash && viemClient.ccipRead !== false) {
    (options.onWarning ?? ((m: string) => console.warn(`[erc8426/issuer] ${m}`)))(
      "this chain verifies signatures its own way (chain.verifyHash), so a claimed account is asked through viem, which follows ERC-3668 off-chain lookups (CCIP read) by default: create the publicClient with ccipRead: false, or a contract a requester names can make this server fetch a URL",
    );
  }
  const is1155 = config.standard === "erc1155";
  const entitlement = options.entitlement ?? (is1155 ? minimumBalance() : ownerOnly());
  let manifestIssuer: PassIssuerIdentity | undefined;
  if (options.manifestIssuer !== undefined) {
    const parsed = parsePassIssuer(options.manifestIssuer, "manifestIssuer");
    if (!parsed.ok) throw new IssuerConfigError(parsed.issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    manifestIssuer = parsed.issuer;
  }
  const relayers: Address[] = [];
  if (config.capability.relayer !== undefined) {
    const listed = Array.isArray(config.capability.relayer) ? config.capability.relayer : [config.capability.relayer];
    for (const r of listed) {
      if (typeof r !== "string" || !isAddress(r, { strict: false }) || isAddressEqual(r, zeroAddress)) {
        throw new IssuerConfigError(`capability.relayer must be an address or a list of addresses, got ${String(r)}`);
      }
      relayers.push(getAddress(r));
    }
    if (relayers.length === 0) throw new IssuerConfigError("capability.relayer lists no address");
    if (!config.capability.enabled) {
      throw new IssuerConfigError("capability.relayer is set but capability.enabled is not: the relayer check guards capability actions only");
    }
    if (typeof chain.isApprovedForAll !== "function" || (!is1155Standard(config) && typeof chain.getApproved !== "function")) {
      throw new IssuerConfigError(
        "capability.relayer needs a chain reader with getApproved and isApprovedForAll: pass publicClient, or add them to your ChainReader",
      );
    }
  }
  const contractAccounts = options.contractAccounts ?? {};
  if (contractAccounts.readController !== undefined && typeof contractAccounts.readController !== "function") {
    throw new IssuerConfigError("contractAccounts.readController must be a function: (account, { blockNumber }) => the controller's address, or null");
  }
  const readController = contractAccounts.readController;
  const rotateOnReclaim = contractAccounts.rotateOnReclaim === true;
  const isContractAccount = contractAccounts.isContractAccount;
  if (rotateOnReclaim && config.mode !== "gated") {
    throw new IssuerConfigError(
      "contractAccounts.rotateOnReclaim needs the gated configuration: it acts on a verified acquire proof, and the public manifest is served with none",
    );
  }
  if (isContractAccount !== undefined && typeof isContractAccount !== "function") {
    throw new IssuerConfigError("contractAccounts.isContractAccount must be a function: (account) => whether it is a contract account");
  }
  const given = resolveStores(options, config, now);
  if (given.passes.replace && !given.passes.create) {
    throw new IssuerConfigError("a pass store with `replace` needs `create` too: without it the first record of a pass is written over whatever another instance wrote");
  }
  const stores: IssuerStores = { ...given, passes: writtenOverWhatWasRead(given.passes) };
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

  // The record of a pass, made when there is none. Claims that arrive
  // together for a new pass each find nothing, and two that each made a
  // record would leave the later write in the store and serve the other
  // claim links that are dead on arrival. So a record is made once: within
  // this instance by taking turns, and between instances by the store's
  // `create`. Whoever comes second is served the record the first one made.
  // Where that cannot be had either, the claim is a read that failed (503,
  // to be tried again) and never a pass that does not work.
  const CREATE_ATTEMPTS = 3;
  const creating = new Map<string, Promise<unknown>>();
  async function loadOrCreate(tokenId: string, account?: Address): Promise<PassRecord> {
    if (is1155 && !account) throw new Error("an ERC-1155 pass record needs its account");
    const key = keyOf(tokenId, account);
    const load = () =>
      lookAgain(async (): Promise<PassRecord | null> => {
        const stored = await stores.passes.get(key);
        if (!stored) return null;
        const record = await settle(stored);
        if (await fill(record)) await stores.passes.put(record);
        return record;
      });
    const found = await load();
    if (found) return found;
    const turn = (creating.get(key) ?? Promise.resolve()).then(async () => {
      for (let attempt = 1; ; attempt++) {
        const made = await load();
        if (made) return made;
        const t = nowSeconds();
        const record: PassRecord = {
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
        if (!given.passes.create) {
          // Nothing is stored to write over; read back, it can be.
          await given.passes.put(record);
          return (await stores.passes.get(key)) ?? record;
        }
        if (await stores.passes.create!(record)) return record;
        // Another instance was first. Its record is the pass; the links
        // minted for this one were never handed out. (Or this one landed and
        // was reported as refused: see putMinted.)
        if (!(await landed(record))) await stores.links.delete(await digestsOf(record));
        if (attempt >= CREATE_ATTEMPTS) throw new IssuerError("read_failed", "the pass is being made by another request; try again");
      }
    });
    const settled = turn.catch(() => undefined);
    creating.set(key, settled);
    void settled.then(() => {
      if (creating.get(key) === settled) creating.delete(key);
    });
    return turn;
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
  // left alone and reported as `stale`. Across instances, on a store
  // with no `replace`, two of them can each mint a link for one subject, and
  // the later write wins.
  //
  // `record` (which the caller goes on to render) is given the result. A
  // subject that could not be told leaves that action's link as it is and
  // is named in `untold`, so a render can leave the link out.
  const turns = new Map<string, Promise<unknown>>();
  function inTurn<T>(key: string, run: () => Promise<T>): Promise<T> {
    const turn = (turns.get(key) ?? Promise.resolve()).then(() => lookAgain(run));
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
  // been sent nothing: its first update is not held back by the signals of
  // the card before it. A pass that goes dark is told so outside the rate,
  // and told again when it comes back, so the content it was sent before
  // says nothing about what it shows after; nothing is kept while it is
  // dark. What a card is OWED is not in its record: a mark in the owed
  // ledger names the serial it is for, and goes when the card does (see
  // `marksOfCard`).
  function forgetUpdates(record: PassRecord): void {
    delete record.renderedAt;
    delete record.pushedDigest;
    delete record.pushedAt;
  }

  const warning = options.onWarning ?? ((message: string) => console.warn(message));
  // The race between two requests about one pass is closed by one method the
  // store has to have. Without it nothing fails, so it is said once here.
  if (!given.passes.replace) {
    warning(
      "[erc8426/issuer] the pass store has no replace (kvStores: give the key-value store compareAndSet; a store of your own: PassStore.replace and create). A pass record is then written over whatever another request wrote meanwhile, as in 0.7.0: where a token or a contract account changes hands in that moment, one request can undo the claim another was just served. See the 0.8.0 entry of the changelog.",
    );
  }
  // What a pass is owed is kept beside the records (`PassStore.owe`), where
  // a whole record written by another instance cannot take it off. A pass
  // store without that ledger cannot be given an update to keep, so nothing
  // is put off on it: no rate is kept, every signal is rendered and pushed
  // as before there was a rate, and the operator is told once.
  type Ledger = Required<Pick<PassStore, "owe" | "owedMarks" | "settleOwed" | "owed">>;
  const hasLedger = (["owe", "owedMarks", "settleOwed", "owed"] as const).every((method) => typeof stores.passes[method] === "function");
  const ledger = stores.passes as PassStore & Ledger;
  if (config.updateRate && !hasLedger) {
    warning(
      "[erc8426/issuer] the pass store has no owed ledger (PassStore.owe, owedMarks, settleOwed and owed), which is where the rate per pass (updateRate) keeps an update it puts off: no rate is kept, and every signal is rendered and pushed, until it has one. memoryStores has it, and kvStores on a key-value store with setAdd, setRemove and setMembers. Set updateRate: false to say so yourself.",
    );
  }
  const rate = hasLedger ? config.updateRate : false;
  const intervalMs = rate ? rate.intervalSeconds * 1000 : 0;
  // `renderedAt` is in whole seconds, rounded up, so a wait can run up to a
  // second past the interval. Longer than that, the stamp is from a clock
  // that runs ahead of this one.
  const EARLY_MS = 1000;
  const LONGEST_WAIT_MS = intervalMs + EARLY_MS;
  // How long until a pass may be rendered for a signal again, by its record.
  const dueIn = (stored: PassRecord) => (stored.renderedAt === undefined ? 0 : stored.renderedAt * 1000 + intervalMs - now());
  const issuedLive = (stored: PassRecord) => stored.lastIssuedTo !== null && !stored.dark;

  // A read, a render or a push of an update that has not settled after this
  // long is given up (`updateRate.timeoutSeconds`), so that one call that
  // never answers (a socket left open, a provider that hangs) holds its
  // pass, and what waits behind that pass, no longer. The work itself
  // cannot be called off: a push given up may still land (see `landedLate`).
  const limitMs = rate ? rate.timeoutSeconds * 1000 : 0;
  type Timer = ReturnType<typeof setTimeout> & { ref?(): unknown; unref?(): unknown };
  function settlesInTime<T>(what: string, work: Promise<T>): Promise<T> {
    let timer: Timer | undefined;
    return Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${what} did not settle within ${limitMs / 1000} s`)), limitMs) as Timer;
        timer.unref?.();
      }),
    ]).finally(() => clearTimeout(timer));
  }

  // "SHOULD NOT push to a pass whose content is unchanged" means knowing
  // what a pass was pushed, and only a provider that says when a push did
  // not land can tell the issuer that (`confirmsPush`). One that does not
  // say so may resolve on a push that never reached the platform, as every
  // provider did before this rule: beside such a provider nothing is taken
  // for pushed, and every update the rate lets through is pushed.
  const unconfirmed = pushers()
    .filter((p) => p.confirmsPush !== true)
    .map((p) => p.format);
  const comparing = rate !== false && !rate.pushUnchanged && unconfirmed.length === 0;
  if (rate && !rate.pushUnchanged && unconfirmed.length > 0) {
    warning(
      `[erc8426/issuer] the provider for "${unconfirmed.join('", "')}" does not set confirmsPush, so its notifyUpdate may resolve when a push did not land: nothing is taken for pushed, and every update the rate lets through is pushed, changed or not. A provider whose notifyUpdate rejects when the platform did not take the update sets confirmsPush: true (the Apple and Google providers released with this issuer do). Set updateRate: { pushUnchanged: true } to say so yourself.`,
    );
  }
  const repushMs = rate ? rate.pushUnchangedAfterSeconds * 1000 : 0;

  // A pass store that hands back only the members it knows (a table with
  // named columns) loses what the rate keeps in the record. No rate is then
  // kept, which is safe: every signal finds no stamp and is rendered, finds
  // no digest and is pushed. The operator is told once. A stamp can also go
  // missing because another instance wrote the record whole in between (in
  // a card's first moments every instance that has read it has it without
  // one), so it is written and read back three times before the store is
  // blamed for what a busy moment did.
  let storeWarned = false;
  async function stampKept(key: string, stored: PassRecord, stamp: number): Promise<void> {
    if (storeWarned) return;
    for (let round = 0; round < 3; round++) {
      stored.renderedAt = stamp;
      await stores.passes.put(stored);
      const kept = await stores.passes.get(key);
      if (!kept || kept.renderedAt !== undefined) return;
      stored = kept;
    }
    storeWarned = true;
    warning(
      "[erc8426/issuer] the pass store did not hand back PassRecord.renderedAt, which the rate per pass (updateRate) keeps in the record, though it was written three times: every signal is rendered and pushed until it does. A PassStore must store the record whole.",
    );
  }

  // What an update is compared by: the content, and whatever each provider
  // says decides its push beside the content (`pushInputs`: a template, a
  // language, the message it would set). Not the account: a pass that is
  // issued to another account is another serial, with no digest yet.
  async function pushDigest(ctx: PassContext): Promise<string> {
    const inputs = await Promise.all(
      pushers().map(async (p) => [p.format, typeof p.pushInputs === "function" ? await p.pushInputs(ctx) : null] as const),
    );
    return digestOf([ctx.content, inputs]);
  }

  // Provider inputs share the render's budget, so an update still fits in
  // its read/render/push turn. Once content is ready, a digest that cannot
  // be obtained only disables comparison: the content can still be pushed.
  async function renderForUpdate(record: PassRecord, owner: Address): Promise<{ content: PassContent; digest: string | undefined }> {
    let rendered: PassContent | undefined;
    let finished = false;
    try {
      return await settlesInTime("the render", renderContent(record, owner, false).then(async (content) => {
        rendered = content;
        // A render that returned after its deadline starts no more work.
        const digest = comparing && !finished ? await pushDigest({ token: token(record.tokenId), owner, content }).catch(() => undefined) : undefined;
        return { content, digest };
      }));
    } catch (error) {
      if (rendered === undefined) throw error;
      return { content: rendered, digest: undefined };
    } finally {
      finished = true;
    }
  }

  // The owed ledger (`PassStore.owe`). A mark is one of a kind (its last
  // part is random). It names the card it is for, what it is, how many
  // tries at the update have failed, and the Unix second before which it
  // does not make the pass due:
  //   <serial>.s.<tries>.<notBefore>.<id>  an update is owed. A signal was
  //     put off (no tries, and due when the pass's interval ends), or a try
  //     failed (due when its back off ends).
  //   <serial>.r.0.<until>.<id>            an update has the pass's turn,
  //     until that second at the latest. After it the instance is taken for
  //     gone, and the update it was making is owed like any other.
  // An update takes the pass's turn by adding its own "r" mark and THEN
  // reading the pass's marks: of two instances that do so in one moment, the
  // later reader finds the other's mark and stands back, so one pass is
  // rendered and pushed by one instance at a time, and an older render is
  // never pushed after a newer one. The marks an update finds when it takes
  // the turn were all made before it reads the state, so its render answers
  // them: it removes exactly those when it is done, with its own. A mark
  // made later is not among them and stays. That is what makes a mark safe
  // where a member of the record is not: no call removes a mark it has not
  // seen, and a record written whole by another instance removes none.
  const markFor = (serial: string, kind: OwedMark["kind"], tries: number, notBefore: number): OwedMark => ({
    raw: `${serial}.${kind}.${tries}.${notBefore}.${newMarkId()}`,
    serial,
    kind,
    tries,
    notBefore,
  });
  function readMark(raw: string): OwedMark | null {
    const parts = raw.split(".");
    if (parts.length !== 5) return null;
    const [serial, kind, tries, notBefore] = parts as [string, string, string, string, string];
    if ((kind !== "s" && kind !== "r") || !/^\d+$/.test(tries) || !/^\d+$/.test(notBefore)) return null;
    return { raw, serial, kind, tries: Number(tries), notBefore: Number(notBefore) };
  }
  const inFlight = (mark: OwedMark) => mark.kind === "r" && mark.notBefore * 1000 > now();

  // The time a turn is held for covers a read, a render and a push at
  // their limit: every update takes the pass's turn before its fresh read
  // (see `signalTurn` and `owedTry`), so that of several instances that
  // find a pass due together one reads the chain and the others do not.
  const TURN_MS = 3 * limitMs + 5000;
  // The back off of an update whose try failed: one interval, then two,
  // then four, an hour at the most (see `later`).
  const LONGEST_BACK_OFF_MS = 3_600_000;
  const backOffMs = (tries: number) => Math.min(intervalMs * 2 ** (tries - 1), LONGEST_BACK_OFF_MS);
  // How far ahead of the clock that wrote it a mark can be: a turn's time
  // ("r"), or the back off of the tries it counts ("s"). A clock that runs
  // a little ahead of this one is believed (a mark put right holds its pass
  // for its whole time, however soon the update it stood for is through);
  // a mark further ahead than a minute past that is from a clock that is
  // wrong, and is held to what this clock says (see `marksOfCard`).
  const markAheadMs = (mark: OwedMark) => (mark.kind === "r" ? TURN_MS : mark.tries > 0 ? backOffMs(mark.tries) : 0);
  const CLOCK_SLACK_MS = 60_000;
  const fromFastClock = (mark: OwedMark) => mark.notBefore * 1000 - now() > markAheadMs(mark) + CLOCK_SLACK_MS;
  // The marks, among those listed, of the card as stored. Every other one
  // is removed: the mark of a card that was superseded, retired or taken
  // dark since (nothing is owed to it), or one this version cannot read.
  // `listed` MUST have been read before `stored` was: a mark with another
  // serial is then of an earlier card, and never of one that came after.
  //
  // How long a mark holds its pass is said by the clock of the instance
  // that wrote it. One from a clock that runs ahead (see `fromFastClock`) is
  // put back as from this clock: a turn's time, or its back off, from now,
  // as `heldFor` does with a stamp. Otherwise an instance whose clock is an
  // hour ahead and that stops in the middle of an update would hold its
  // pass for that hour on every other instance. The new mark is added
  // before the old one goes, so the pass is never without it.
  async function marksOfCard(key: string, stored: PassRecord | null, listed: readonly string[]): Promise<OwedMark[]> {
    const card: OwedMark[] = [];
    const gone: string[] = [];
    for (const raw of new Set(listed)) {
      const mark = readMark(raw);
      if (!mark || !stored || !issuedLive(stored) || mark.serial !== stored.serial) gone.push(raw);
      else if (fromFastClock(mark)) {
        const bounded = markFor(mark.serial, mark.kind, mark.tries, Math.ceil((now() + markAheadMs(mark)) / 1000));
        await ledger.owe(key, bounded.raw);
        card.push(bounded);
        gone.push(raw);
      } else card.push(mark);
    }
    if (gone.length > 0) await ledger.settleOwed(key, gone);
    return card;
  }
  // How long the stored record holds the pass for. A stamp further ahead
  // than an interval can be is from a clock that runs ahead of this one:
  // the pass is held one interval from now, not until that clock's time.
  async function heldFor(stored: PassRecord): Promise<number> {
    const wait = dueIn(stored);
    if (wait <= LONGEST_WAIT_MS) return wait;
    stored.renderedAt = Math.ceil(now() / 1000);
    await stores.passes.put(stored);
    return dueIn(stored);
  }
  // While another update has a pass's turn, this one looks again: soon at
  // first, since an update is mostly through in well under a second, then
  // after half as long again as the turn has been held so far, and never
  // after it runs out. So a turn that nobody holds any more (its instance
  // stopped in the middle of an update) costs every other instance about a
  // dozen looks at the ledger in its whole time, not one every half second,
  // and an update that is slow and still alive holds the next one for half
  // as long again as it took, at most. Not after the same time on every
  // instance: two that stood back from each other would otherwise meet
  // again. `held`: the marks in flight.
  function standBackMs(held: readonly OwedMark[]): number {
    const left = Math.max(0, Math.max(...held.map((mark) => mark.notBefore * 1000)) - now());
    const heldSoFar = Math.max(0, TURN_MS - left);
    return Math.min(heldSoFar / 2, left) + 250 + Math.floor(Math.random() * 500);
  }
  // How long until an owed pass is to be tried: when its interval has
  // ended and the first of its marks is due. The sweep goes by this before
  // it writes anything for a pass.
  function owedWait(stored: PassRecord, card: readonly OwedMark[]): number {
    const held = dueIn(stored);
    const first = Math.min(...card.map((mark) => mark.notBefore * 1000 - now()));
    return Math.max(held > LONGEST_WAIT_MS ? 0 : held, first);
  }

  // Take a pass's turn among every instance, for an update of the card with
  // this serial. Resolves to the turn; to a wait where it is not the pass's
  // turn (inside its interval, or another update has it); or to null where
  // there is nothing to update (the card is gone, or, for a try at an owed
  // update, nothing is owed any more).
  //
  // `seen`: this is a try at an owed update and not a signal, with the
  // marks its caller has seen for the pass beside the ones under its own
  // key (the sweep reads the whole collection's). A signal that is not
  // given the turn is put off: it leaves a mark. A try leaves none, since
  // the marks it came for stand.
  async function takeTurn(key: string, serial: string, seen?: readonly string[]): Promise<Turn | { wait: number } | null> {
    if (seen) {
      // A look before anything is written: where nothing is owed any more,
      // or another update has the turn, the try costs one read. (A mark
      // from a clock that runs ahead is put right below, not stood back
      // for here.)
      const before = [...(await ledger.owedMarks(key)), ...seen].map(readMark);
      if (before.length === 0) return null;
      const held = before.filter((mark): mark is OwedMark => mark !== null && mark.serial === serial && inFlight(mark) && !fromFastClock(mark));
      if (held.length > 0) return { wait: standBackMs(held) };
    }
    // This update's own mark first, then the marks, then the record (so a
    // mark of another serial is of an earlier card: see `marksOfCard`).
    const own = markFor(serial, "r", 0, Math.ceil((now() + TURN_MS) / 1000));
    await ledger.owe(key, own.raw);
    const giveBack = async <T>(result: T): Promise<T> => {
      await ledger.settleOwed(key, [own.raw]);
      return result;
    };
    try {
      const listed = await ledger.owedMarks(key);
      const stored = await stores.passes.get(key);
      const answered = (await marksOfCard(key, stored, [...listed, ...(seen ?? [])])).filter((mark) => mark.raw !== own.raw);
      // Superseded, retired or dark since: its marks went with it, this
      // update's own among them.
      if (!stored || stored.serial !== serial || !issuedLive(stored)) return null;
      // Nothing is owed any more: another instance's update, or a signal's,
      // has answered what this try came for.
      if (seen && answered.length === 0) return giveBack(null);
      let wait = await heldFor(stored);
      // A try also waits for the first of its marks: one left by a try that
      // failed is not due before its back off ends.
      if (seen) wait = Math.max(wait, Math.min(...answered.map((mark) => mark.notBefore * 1000 - now())));
      // Another update has the pass's turn, on another instance or in this
      // process: this one stands back.
      if (wait <= 0 && answered.some(inFlight)) wait = standBackMs(answered.filter(inFlight));
      if (wait > 0) {
        if (!seen) await ledger.owe(key, markFor(serial, "s", 0, 0).raw);
        return giveBack({ wait });
      }
      // This update answers every mark found, and every signal up to now.
      stored.renderedAt = Math.ceil(now() / 1000);
      await stores.passes.put(stored);
      return { own, answered, stamp: stored.renderedAt, record: stored };
    } catch (error) {
      // A store call failed once this update had the turn: it is given back
      // where the store lets it, so that the next try does not stand back
      // from it for a turn's time.
      await ledger.settleOwed(key, [own.raw]).catch(() => undefined);
      throw error;
    }
  }

  // An update that was not made (the read could not be taken, the render or
  // the push failed or was given up) is still owed, and is tried again
  // later: after one interval, then two, then four, an hour at the most
  // between tries, OWED_TRIES tries in all. One mark takes the place of the
  // marks the try answered and carries the count, so the tries are counted
  // for the pass wherever they are made. After the last one the update is
  // given up and reported: a render that throws every time, or a platform
  // that refuses every push, is not tried for ever, and the pass's next
  // signal starts afresh.
  const OWED_TRIES = 10;
  async function later(key: string, pass: OwedPassRef, turn: Turn): Promise<void> {
    const tries = Math.max(0, ...turn.answered.map((mark) => mark.tries)) + 1;
    const replaced = [turn.own.raw, ...turn.answered.map((mark) => mark.raw)];
    if (tries >= OWED_TRIES) {
      await ledger.settleOwed(key, replaced);
      onError(new Error(`the update of the pass of token ${pass.tokenId} was given up after ${OWED_TRIES} tries; its next signal starts afresh`), {
        operation: "update:gave-up",
        tokenId: pass.tokenId,
      });
      return;
    }
    const wait = backOffMs(tries);
    // The new mark first: the pass is never without one in between.
    await ledger.owe(key, markFor(pass.serial, "s", tries, Math.ceil((now() + wait) / 1000)).raw);
    await ledger.settleOwed(key, replaced);
    arm(pass, wait, true);
  }

  // The rate per pass (Pass Issuer requirements), in one place. Every
  // update that follows a signal comes through here: a PassUpdate or a
  // BatchPassUpdate, an action's notifyUpdate, an ERC-1155 transfer that
  // changed a balance. "A Pass Issuer SHOULD therefore keep the renders and
  // pushes for each pass within a rate it documents, coalescing signals
  // that arrive faster, however many arrive and whoever causes them":
  //  - A pass is rendered for a signal at most once per interval. The first
  //    signal is rendered at once. One that arrives inside the interval is
  //    put off: the pass is marked as owed an update, and one render when
  //    the interval ends answers every signal that arrived meanwhile. It
  //    reads the state as it is then, so the newest state is what reaches
  //    the pass.
  //  - The mark is in the owed ledger before the signal's caller is
  //    answered, and it stays until an update that took the pass's turn
  //    after the mark was made has completed. So the update does not depend
  //    on this process: its timer is the fast path (see `arm`), and where
  //    the process is gone, the pass's next signal or `sendOwed` on any
  //    instance makes the update. An update that fails leaves the pass owed
  //    in the same way (see `later`), and so does an instance that stops in
  //    the middle of one: its own mark outlasts it.
  //  - "SHOULD NOT push to a pass whose content is unchanged": content with
  //    the digest of the last content pushed is rendered and not pushed.
  //    The digest only ever names content every provider took: a push that
  //    was refused or did not settle, or content with no digest, removes
  //    it, so the next update is pushed whatever it renders. The first
  //    update of a card is always pushed: its copies were acquired at
  //    different moments, and only a push tells the issuer what all of
  //    them show. A digest is believed for `pushUnchangedAfterSeconds` and
  //    no longer; `pushUnchanged` switches the comparison off.
  //  - Nothing is counted, so nothing runs out: "SHOULD NOT bound them by a
  //    count kept for each token, since one account can fill a count for a
  //    token before another account claims". What is kept is the time of
  //    the last render, for each pass, in its own record.
  //  - "never holding back the update that supersedes, retires, or takes
  //    dark a pass": none of those comes through here (see `notify`), and a
  //    signal's fresh read is taken whatever the rate says (see
  //    `signalTurn`), so a loss is found and acted on at once.
  // The record carries the stamp and the digest. On a store with no
  // `replace` a whole record written by another instance between
  // a read and a write here can put an older stamp or an older digest back.
  // An older stamp costs a render inside the interval. An older digest
  // costs a push of content the pass already shows, or, where the content
  // has since gone back to exactly what that digest names, holds the change
  // until the digest is no longer believed. Neither loses what a pass is
  // owed, which is not in the record. Within this process a signal writes
  // the record only in the pass's turn, on the record as stored (see
  // `touch`).
  //
  // With the rate on, every update comes here with the pass's turn, taken
  // before its fresh read (`owed`: see `signalTurn` and `owedTry`), and is
  // told what became of it. A signal for a pass the rate keeps nothing for
  // (one that is not issued live) has nothing to push here.
  async function refresh(record: PassRecord, holder: Address, owed?: OwedTry): Promise<void> {
    // The read of this try was given up at its limit and its turn handed
    // on: what the read came to is not rendered, since another instance may
    // have the turn by now.
    if (owed?.cut) return;
    if (owed) owed.reached = true;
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
      if (current.renderedAt !== undefined || current.pushedDigest !== undefined || current.pushedAt !== undefined) {
        await inTurn(key, async () => {
          const stored = await stores.passes.get(key);
          if (!live(stored)) return;
          forgetUpdates(stored);
          await stores.passes.put(stored);
        });
      }
      return;
    }

    if (!owed) return;
    const turn = owed.turn;
    // This update's own mark first: where a call cut short leaves the
    // marks it answered, the next update renders once more and does not
    // stand back from a turn that is over.
    const done = [turn.own.raw, ...turn.answered.map((mark) => mark.raw)];
    // Not made: the pass is owed this update, later.
    const notMade = async () => {
      await later(key, record, turn);
      owed.outcome = "failed";
    };

    let prepared: { content: PassContent; digest: string | undefined };
    try {
      prepared = await renderForUpdate(record, holder);
    } catch (error) {
      onError(error, { operation: "update:render", tokenId: record.tokenId });
      return notMade();
    }
    // No digest (the comparison is off, or the content cannot be given
    // one): pushed, as every update was before there was a rate.
    const { content, digest } = prepared;
    const ctx = ctxOf(content);
    const push = await inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!live(stored)) return null;
      if (stored.renderedAt === undefined) await stampKept(key, stored, turn.stamp);
      // Unchanged, and pushed recently enough for the digest to be believed.
      const unchanged = digest !== undefined && stored.pushedDigest === digest && stored.pushedAt !== undefined && now() - stored.pushedAt * 1000 < repushMs;
      return !unchanged;
    });
    if (push === null) {
      // Superseded, retired or dark while it rendered: never pushed, and
      // nothing is owed to this card.
      await ledger.settleOwed(key, done);
      owed.outcome = "none";
      return;
    }
    if (push) {
      const sending = send(ctx, "update");
      let taken = false;
      try {
        taken = await settlesInTime("the push", sending);
      } catch (error) {
        onError(error, { operation: "update:push", tokenId: record.tokenId });
        void sending.then(() => landedLate(record));
      }
      await inTurn(key, async () => {
        const stored = await stores.passes.get(key);
        if (!live(stored)) return;
        // Only what every provider took is remembered as pushed. After a
        // push that was refused or given up, or one with no digest, what
        // the copies show is not known, and the next update is pushed.
        if (taken && digest !== undefined) {
          stored.pushedDigest = digest;
          stored.pushedAt = nowSeconds();
        } else if (stored.pushedDigest === undefined && stored.pushedAt === undefined) return;
        else {
          delete stored.pushedDigest;
          delete stored.pushedAt;
        }
        await stores.passes.put(stored);
      });
      // A provider did not take it, or it did not settle: sent again later.
      if (!taken) return notMade();
    }
    try {
      await ledger.settleOwed(key, done);
    } catch (error) {
      // The update was made, and the signal's caller is not told that it
      // failed. What the ledger still holds for it goes with the pass's next
      // update once this turn's time is up, which this process makes itself
      // where nothing comes sooner: one render, and no push of what the
      // pass already shows.
      onError(error, { operation: "update:owed", tokenId: record.tokenId });
      arm(record, afterThrow(key), true);
    }
    owed.outcome = "made";
  }

  // A push that was given up at the limit may still land, and then perhaps
  // after a newer one: once that call has settled, what the copies show is
  // not known again. The digest goes, and the pass is owed one more update,
  // which is pushed whatever it renders.
  async function landedLate(record: PassRecord): Promise<void> {
    const key = passRecordKey(record);
    try {
      const stored = await inTurn(key, async () => {
        const current = await stores.passes.get(key);
        if (!current || current.serial !== record.serial || !issuedLive(current)) return null;
        if (current.pushedDigest !== undefined || current.pushedAt !== undefined) {
          delete current.pushedDigest;
          delete current.pushedAt;
          await stores.passes.put(current);
        }
        await ledger.owe(key, markFor(current.serial, "s", 0, 0).raw);
        return current;
      });
      if (stored) arm(stored, Math.max(dueIn(stored), 0), true);
    } catch (error) {
      onError(error, { operation: "update:push", tokenId: record.tokenId });
    }
  }

  // Render a pass for a request: the manifest, or a pass file. That content
  // reaches a copy with no push (and every copy, where the provider keeps
  // one object for them all). Where it is not the content the pass was last
  // pushed, a signal was missed or the content moves with time, and the
  // digest no longer says what every copy shows: it is forgotten, so the
  // pass's next update is pushed whatever it renders.
  async function renderForRequest(record: PassRecord, owner: Address): Promise<PassContent> {
    const content = await renderContent(record, owner, false);
    if (!comparing) return content;
    const key = passRecordKey(record);
    const digest = await settlesInTime("the push inputs", pushDigest({ token: token(record.tokenId), owner, content })).catch(() => undefined);
    await inTurn(key, async () => {
      const stored = await stores.passes.get(key);
      if (!stored || stored.serial !== record.serial || stored.pushedDigest === undefined || stored.pushedDigest === digest) return;
      delete stored.pushedDigest;
      delete stored.pushedAt;
      await stores.passes.put(stored);
    });
    return content;
  }

  // The fast path for an update that is owed: a timer in this process. The
  // update itself is owed by the ledger and not by this timer, so nothing
  // is lost with the process: see `sendOwed`. When the timer runs it tries
  // the update (see `owedTry`): it looks at the ledger first, since the
  // update may have been made by another instance, and then nothing is
  // left to do.
  //
  // One timer for each pass, set for the earliest time asked for. There are
  // two kinds. The timer of a signal that was put off is what
  // `updatesSettled` waits for: the update a caller was promised when the
  // interval ends. A timer that only looks again later (after a try that
  // failed, or once another instance's update is through) is a backstop
  // for a process that lives long enough to run it, and `updatesSettled`
  // does not wait for it: a function that stops leaves that update to the
  // sweep.
  //
  // The timer does not keep a process alive by itself where the runtime
  // can say so (Node, Bun): a script that is done exits, as it did before
  // there was a rate. `updatesSettled` holds the process for as long as it
  // is awaited.
  interface Owing {
    pass: OwedPassRef;
    /// When the timer runs, on the issuer's clock.
    at: number;
    backstop: boolean;
    /// Held by `updatesSettled`: the timer keeps the process alive.
    held: boolean;
    running: boolean;
    timer: Timer;
    settled: Promise<void>;
    resolve(): void;
    /// Asked for while this one ran: set when it is done.
    next?: { wait: number; backstop: boolean };
  }
  const owing = new Map<string, Owing>();
  // One at a time, as a BatchPassUpdate's passes and the sweep's are taken:
  // the passes a batch put off fall due together, and their renders and
  // pushes would otherwise all start at once.
  let paying: Promise<void> = Promise.resolve();
  function start(entry: Owing, waitMs: number): Timer {
    const timer = setTimeout(() => void (paying = paying.then(() => pay(entry)).catch(() => undefined)), waitMs) as Timer;
    if (!entry.held) timer.unref?.();
    return timer;
  }
  function arm(pass: OwedPassRef, waitMs: number, backstop = false): void {
    const key = passRecordKey(pass);
    const wait = Math.min(Math.max(waitMs, 0), backstop ? LONGEST_BACK_OFF_MS + EARLY_MS : LONGEST_WAIT_MS);
    // The card as the newest caller knows it: a pass that was issued again
    // since the timer was set is tried under its new serial.
    const named: OwedPassRef = { tokenId: pass.tokenId, serial: pass.serial, ...(pass.account ? { account: pass.account } : {}) };
    const entry = owing.get(key);
    if (entry?.running) {
      entry.next = entry.next ? { wait: Math.min(entry.next.wait, wait), backstop: entry.next.backstop && backstop } : { wait, backstop };
      entry.pass = named;
      return;
    }
    const at = now() + wait;
    if (entry) {
      entry.pass = named;
      // The timer that is set covers this one, unless this one is sooner,
      // or is the timer of a signal (which `updatesSettled` waits for) where
      // that one only looks again.
      const sooner = at < entry.at;
      const promised = entry.backstop && !backstop;
      if (!sooner && !promised) return;
      clearTimeout(entry.timer);
      entry.at = Math.min(entry.at, at);
      entry.backstop = entry.backstop && backstop;
      entry.timer = start(entry, Math.max(entry.at - now(), 0));
      return;
    }
    let resolve!: () => void;
    const settled = new Promise<void>((done) => (resolve = done));
    const fresh = { pass: named, at, backstop, held: false, running: false, settled, resolve } as Owing;
    fresh.timer = start(fresh, wait);
    owing.set(key, fresh);
  }
  // A card that a signal's fresh read found lost, and acted on, is owed
  // nothing: the timer this process had set for it goes (unless it is
  // running), and `updatesSettled` does not wait for it. Its marks go when
  // the ledger is next read for the pass.
  function disarm(pass: OwedPassRef): void {
    const key = passRecordKey(pass);
    const entry = owing.get(key);
    if (!entry || entry.running || entry.pass.serial !== pass.serial) return;
    clearTimeout(entry.timer);
    owing.delete(key);
    entry.resolve();
  }

  // The rate's word on a signal, given before the signal's fresh read: the
  // pass's turn, taken; "later" where the signal is put off (the pass was
  // rendered inside its interval) or another update has the turn, which the
  // ledger says before the signal's caller is answered, with the timer set;
  // or null where the rate keeps nothing for it (the rate is off, nothing
  // pushes, or the pass is not issued live: what supersedes, retires, takes
  // dark or brings back a pass never comes through the rate).
  //
  // Before the read, so that every write an update makes as it takes the
  // turn (its mark, and the stamp, which is a write of the whole record)
  // comes before the read that would see a transfer. On a store with
  // no `replace` a rotation that lands on another instance between
  // this update's read of the record and its write of the stamp is written
  // over with the card it superseded. The fresh read after it then finds
  // the transfer, and the card is superseded again: nothing live is
  // rendered for it, and nothing is pushed to it after its voided push. A
  // signal that is put off still has its fresh read, so a loss is acted on
  // at once.
  async function signalTurn(record: PassRecord): Promise<Turn | "later" | null> {
    if (!rate || pushers().length === 0 || !issuedLive(record)) return null;
    const key = passRecordKey(record);
    const taken = await inTurn(key, async () => {
      // The record in hand was read for this signal, a moment ago. Where
      // it says the pass was rendered inside the interval, the signal is
      // put off, and the ledger says so before its caller is answered. It
      // is not read again for that: a stamp only moves on, and a mark left
      // for a card that has gone meanwhile goes with it. (A stamp too far
      // ahead to be this clock's is for `takeTurn` to put right.)
      const wait = dueIn(record);
      if (wait > 0 && wait <= LONGEST_WAIT_MS) {
        await ledger.owe(key, markFor(record.serial, "s", 0, 0).raw);
        return { wait };
      }
      return takeTurn(key, record.serial);
    });
    // Superseded, retired or taken dark since this signal read the record:
    // nothing to render for that card, and the read still to take.
    if (taken === null) return "later";
    if ("own" in taken) return taken;
    // A stand back longer than an interval is from a turn held long, which
    // `updatesSettled` does not wait out: a function that stops leaves the
    // update to the sweep. (Where the read that follows finds the pass lost
    // and acts on it, the timer goes again: see `disarm`.)
    arm(record, taken.wait, taken.wait > LONGEST_WAIT_MS);
    return "later";
  }

  // An update that has the pass's turn, made as every update is: its fresh
  // read first, then the render and the push (see `refresh`). The read is
  // held to the limit a render and a push are held to: one that has not
  // brought the update as far as the rate by then is given up. An update
  // that does not get that far for any reason (the read could not be taken
  // or did not settle, or found nothing to render for now, such as a loss
  // that is not yet borne out) leaves the same update owed, later; one whose
  // read found the pass lost and acted on it leaves nothing owed to that
  // card. What stopped it, if anything did, is the caller's to report:
  // `report` does so for a try at an owed update.
  type Refreshed = "none" | "updated" | "failed" | "burned" | "rotated" | "lost";
  async function madeInTurn(
    pass: OwedPassRef,
    turn: Turn,
    report: boolean,
  ): Promise<{ outcome: "made" | "none" | "failed"; result?: Refreshed; failure?: { error: unknown; cut: boolean } }> {
    const key = passRecordKey(pass);
    const tried: OwedTry = { turn };
    let timer: Timer | undefined;
    let result: Refreshed | undefined;
    let failure: { error: unknown; cut: boolean } | undefined;
    try {
      const work: Promise<Refreshed> = is1155 ? refreshAccount(pass.tokenId, pass.account!, tried) : refreshToken(pass.tokenId, tried);
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (tried.reached) return;
          tried.cut = true;
          reject(new Error(`the read did not settle within ${limitMs / 1000} s`));
        }, limitMs) as Timer;
        timer.unref?.();
      });
      result = await Promise.race([work, limit]);
    } catch (error) {
      failure = { error, cut: tried.cut === true };
      if (report) onError(error, { operation: "update:read", tokenId: pass.tokenId });
    } finally {
      clearTimeout(timer);
    }
    const done = { ...(result === undefined ? {} : { result }), ...(failure ? { failure } : {}) };
    if (tried.outcome) return { outcome: tried.outcome, ...done };
    const stored = await stores.passes.get(key);
    if (stored && stored.serial === pass.serial && issuedLive(stored)) {
      await later(key, pass, turn);
      return { outcome: "failed", ...done };
    }
    await ledger.settleOwed(key, [turn.own.raw, ...turn.answered.map((mark) => mark.raw)]);
    return { outcome: "none", ...done };
  }

  // One try at an owed update (its timer, or the sweep). The pass's turn
  // is taken first, which costs one read of the ledger where nothing is
  // owed any more; then the update is made as a signal's is (see
  // `madeInTurn`). Never throws for the read.
  async function owedTry(pass: OwedPassRef, seen: readonly string[] = []): Promise<{ outcome: "made" | "none" | "failed" } | { outcome: "waiting"; wait: number }> {
    const key = passRecordKey(pass);
    const turn = await inTurn(key, () => takeTurn(key, pass.serial, seen));
    if (turn === null) return { outcome: "none" };
    if (!("own" in turn)) return { outcome: "waiting", wait: turn.wait };
    return { outcome: (await madeInTurn(pass, turn, true)).outcome };
  }

  // A try that threw (a call on the store that failed, the ledger's or the
  // record's) has written nothing that says when to look again, and the
  // update is still owed. So this process tries it again itself: after one
  // interval, then two, then four, an hour at the most between tries, for as
  // long as it lives and the store keeps failing. A store that is down for
  // an hour costs about nine tries for each pass that was owed. Counted for
  // each pass, and forgotten at the first try that does not throw.
  const thrown = new Map<string, number>();
  function afterThrow(key: string): number {
    const times = (thrown.get(key) ?? 0) + 1;
    thrown.set(key, times);
    return backOffMs(times);
  }

  async function pay(entry: Owing): Promise<void> {
    const key = passRecordKey(entry.pass);
    entry.running = true;
    let threw = false;
    try {
      const tried = await owedTry(entry.pass);
      thrown.delete(key);
      // Not the pass's turn: this timer ran a moment early (the stamp is
      // rounded up), or another update has the turn, or one has just been
      // made that did not answer for the signal this timer is for. It is
      // set again as it was. A wait longer than an interval is the back off
      // of a try that failed, or a stand back from a turn held long, neither
      // of which `updatesSettled` waits for.
      if (tried.outcome === "waiting") arm(entry.pass, tried.wait, entry.backstop || tried.wait > LONGEST_WAIT_MS);
    } catch (error) {
      threw = true;
      onError(error, { operation: "update:owed", tokenId: entry.pass.tokenId });
    } finally {
      owing.delete(key);
      if (entry.next) arm(entry.pass, entry.next.wait, entry.next.backstop);
      if (threw) arm(entry.pass, afterThrow(key), true);
      entry.resolve();
    }
  }

  // The pass that a key of the ledger and its marks name, for a timer,
  // where its record could not be read.
  function passOf(key: string, marks: readonly string[]): OwedPassRef | null {
    const serial = marks.map(readMark).find((mark) => mark !== null)?.serial;
    if (serial === undefined) return null;
    const [tokenId, account] = key.split(":") as [string, string | undefined];
    return { tokenId, serial, ...(account ? { account: getAddress(account) } : {}) };
  }

  // The sweep: make every owed update whose turn has come, whichever
  // process left it. See `Issuer.sendOwed`. A pass whose store call fails
  // is reported and left, and the sweep goes on to the next one; this
  // process then tries it again itself, as after a timer's try that threw.
  async function sendOwed(): Promise<OwedSummary> {
    const summary: OwedSummary = { made: 0, left: 0 };
    if (!rate) return summary;
    const all = await ledger.owed();
    // From another pass each run, so that one whose read or render runs to
    // its limit is not ahead of the same passes every time.
    const from = Math.floor(Math.random() * all.length);
    for (const { key, marks } of [...all.slice(from), ...all.slice(0, from)]) {
      let stored: PassRecord | null = null;
      try {
        stored = await stores.passes.get(key);
        const card = await marksOfCard(key, stored, marks);
        if (!stored || card.length === 0) continue;
        // Only an update that an instance is making now: that one is its
        // own until its time is up, and the pass is owed until then.
        if (card.every(inFlight)) {
          summary.left++;
          continue;
        }
        const wait = owedWait(stored, card);
        if (wait > 0) {
          // Not its turn yet. Where this process lives that long, its timer
          // makes it; otherwise the next sweep does.
          if (wait <= LONGEST_WAIT_MS) arm(stored, wait);
          summary.left++;
          continue;
        }
        const tried = await owedTry(stored, marks);
        thrown.delete(key);
        if (tried.outcome === "waiting") arm(stored, tried.wait, tried.wait > LONGEST_WAIT_MS);
        if (tried.outcome === "made" || tried.outcome === "none") summary.made++;
        else summary.left++;
      } catch (error) {
        onError(error, { operation: "update:owed", tokenId: key.split(":")[0]! });
        summary.left++;
        const pass = stored ?? passOf(key, marks);
        if (pass) arm(pass, afterThrow(key), true);
      }
    }
    return summary;
  }

  // What `updatesSettled` waits for, at most: one interval for the timer,
  // and a read, a render and a push that each run to their limit.
  const SETTLE_LIMIT_MS = LONGEST_WAIT_MS + 3 * limitMs;
  async function updatesSettled(): Promise<void> {
    const until = Date.now() + SETTLE_LIMIT_MS;
    // A timer that ran before its pass's turn sets the next one, and a
    // signal that was put off meanwhile sets one too, so look again until
    // none is left.
    for (;;) {
      const waiting = [...owing.values()].filter((entry) => !entry.backstop);
      if (waiting.length === 0 || Date.now() >= until) break;
      for (const entry of waiting) {
        entry.held = true;
        entry.timer.ref?.();
      }
      await Promise.all(waiting.map((entry) => entry.settled));
    }
  }

  // Write a record that links were just minted for, and take them back where
  // another request wrote the record first: they were never handed out. A
  // write can also have landed and been reported as refused (its reply was
  // lost, it was sent again, and the record was written over since), and then
  // the links are live: what is stored says so.
  async function putMinted(next: PassRecord, minted: string[]): Promise<void> {
    try {
      await stores.passes.put(next);
    } catch (error) {
      if (!(error instanceof RecordChanged)) throw error;
      if (await landed(next)) return;
      await stores.links.delete(minted).catch(() => undefined);
      throw error;
    }
  }
  // Whether the stored record is the one `made` became: it has its serial and
  // every download seed, which are random. (A pass that goes dark keeps its
  // serial, and with no file provider it has no seeds: there it is the dark
  // mark that tells.)
  async function landed(made: PassRecord): Promise<boolean> {
    const stored = await stores.passes.get(passRecordKey(made));
    return stored !== null && stored.serial === made.serial && Object.entries(made.downloads).every(([format, seed]) => stored.downloads[format] === seed) && (Object.keys(made.downloads).length > 0 || stored.dark === made.dark);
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
  //  keeps the holder and the date, or takes the later one of the claim that
  //  brought it about.
  //  `control` is what the claim that brings the rotation about was read
  //  under, and is stored beside the new holder (see `PassRecord.controller`
  //  and `owners`). A "transfer" leaves nobody issued, so none; an
  //  "owner_request" with none keeps what the holder has.
  //  `says` is what the old card is told, where that is not what the reason
  //  implies: an owner who left a Safe moved no token.
  //  `lostAt` is the block of the read or the transfer log that brings a
  //  "transfer" about, and the account that read found entitled in the
  //  holder's place: both stay on the record while it is issued to no one
  //  (see `keep`).
  // `written`: called with the new record the moment it is stored, before
  // the old links are deleted and the cards told, so a caller learns of the
  // rotation even where a later step throws.
  async function rotateRecord(record: PassRecord, reason: RotationReason, holder: Address | null, block?: bigint, control?: AccountControl, says?: SupersededReason, lostAt?: Kept, written?: (next: PassRecord) => void): Promise<PassRecord> {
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
    if (reason === "transfer" || (reason === "claim" && control === undefined)) {
      delete next.controller;
      delete next.owners;
    } else if (control) {
      next.controller = control.controller;
      setOwners(next, control);
      if (reason === "owner_request") dateHeld(next, block);
    }
    // A retired pass is gone, not dark: the next claim starts a new one.
    if (reason === "transfer") delete next.dark;
    if (reason !== "owner_request") {
      dateIssuance(next, reason === "claim" ? block : undefined);
    }
    // A pass that is issued to no one after this keeps the block it was lost
    // at: the one this rotation is given, or the one kept already where this
    // is a later rotation of a pass that nobody holds.
    keep(next, keptOf(record), reason === "transfer" ? lostAt : undefined);
    await fill(next);
    // The record is the source of truth for which tokens are current, so it
    // is written first: from this moment the old tokens resolve to nothing
    // even if deleting them below fails.
    await putMinted(next, await digestsOf(next));
    written?.(next);
    await stores.links.delete(await digestsOf(record));
    // A new account's claim is a change of hands like an observed transfer;
    // only the owner's own request keeps the holder, and its pass says so.
    if (record.lastIssuedTo) await notify(record, record.lastIssuedTo, says ?? (reason === "owner_request" ? "reset" : "transfer"), "supersede");
    return next;
  }

  // A burned token: void the holder's installed passes without rendering
  // (render would read a token that no longer exists) and retire every link
  // and download. Nothing is minted in their place; a re-mint starts over.
  // `lostAt`: the block of the read or the log that shows the burn, which
  // stays on the record (see `keep`).
  async function burnRecord(record: PassRecord, lostAt?: Kept): Promise<void> {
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
    delete next.controller;
    delete next.owners;
    forgetUpdates(next);
    keep(next, keptOf(record), lostAt && { block: lostAt.block });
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
  // `lostAt`: the block of the read that found the loss, where it was taken
  // at a named one. It stays on the record, retired or dark (see `keep`).
  async function lose(record: PassRecord, lostAt?: Kept): Promise<"retired" | "dark"> {
    if (!is1155 || config.lostEntitlement === "retire") {
      await rotateRecord(record, "transfer", null, undefined, undefined, undefined, lostAt);
      return "retired";
    }
    const dark: PassRecord = { ...record, dark: true, updatedAt: Math.max(nowSeconds(), record.updatedAt) };
    keep(dark, undefined, lostAt && { block: lostAt.block });
    const next = await replaceDownloads(dark);
    if (next.lastIssuedTo) await notify(next, next.lastIssuedTo, false, "dark");
    return "dark";
  }

  // What stays of a loss while a pass is issued to no one, or is dark
  // (`PassRecord.lost`): the block of the read or the transfer log that
  // retired it or took it dark, and the account that read found entitled in
  // the holder's place, where it found one. Through 0.8.1 a retired pass kept
  // no block. Now a claim read before the block kept is a failed read.
  //
  // The block is a state of the chain this issuer has seen, in which the
  // account that held the pass was no longer entitled. A claim, a rotation
  // request or a signed action read before it rests on an earlier state, and
  // the issuer can tell: it is a failed read, and nothing is issued, rotated
  // or run on it (see `afterLoss`). One account is served on such a read: the
  // one the read at the block kept found entitled, where an earlier read
  // still finds it. Without that the new owner would wait behind every
  // backend one block under the read that retired.
  //
  // What `found` is. A read in this issuer is taken for one account and says
  // whether that account is entitled; it names nobody else. So the account
  // is only known where the issuer asked for it: under ERC-721, the owner at
  // the head the loss was read at, where one more read at that head finds
  // the entitlement policy admits that owner (see `verifiedLoss`). The new
  // owner after a sale, the owner after a rental has ended or a delegation
  // was revoked. Nobody where the owner is not entitled (an exclusive rental
  // that started), after a burn, after a change of control (the account
  // still holds, and a claim on an earlier read would be signed by whoever
  // controlled it then), after a transfer log (a log is not a read: its
  // recipient need not be entitled, and may have moved the token on in the
  // same block), and under ERC-1155 (the record is one account's, and it is
  // that account the read found short).
  //
  // Forward only, the two together. A later retirement or transfer log at a
  // higher block takes their place; one at the block kept or below changes
  // nothing (a read is the state at the end of its block, so a log of that
  // block is not newer). A read that refuses its account moves nothing: it
  // names nobody, and a block moved without an account would let a
  // stranger's refused claims at the head keep the owner failing behind
  // every backend a block under them.
  //
  // Read only on a record that is issued to no one, or dark, and whose
  // generation is the one it was written for (see `PassRecord.lost`).
  interface Kept {
    block: bigint;
    found?: Address;
  }
  function keptOf(record: PassRecord): Kept | undefined {
    const lost = record.lost;
    if (!lost || lost.generation !== record.generation || (record.lastIssuedTo !== null && !record.dark)) return undefined;
    if (typeof lost.block !== "string" || !/^\d+$/.test(lost.block)) return undefined;
    return { block: BigInt(lost.block), ...(lost.found && isAddress(lost.found, { strict: false }) ? { found: getAddress(lost.found) } : {}) };
  }
  // Write on `next` what is kept of a loss: `at` where it is newer than what
  // was kept `before`, and otherwise what was kept. Nothing on a pass that
  // is issued live.
  function keep(next: PassRecord, before: Kept | undefined, at: Kept | undefined): void {
    const kept = at !== undefined && (before === undefined || at.block > before.block) ? at : before;
    if (kept === undefined || (next.lastIssuedTo !== null && !next.dark)) delete next.lost;
    else next.lost = { block: kept.block.toString(), ...(kept.found ? { found: kept.found } : {}), generation: next.generation };
  }

  // A claim, a rotation request or a signed action by `account`, read at
  // `block`, for a pass that is issued to no one or is dark. Resolves to the
  // block a pass issued on it is dated with. Where the read is from before
  // the block kept it throws `read_failed`, unless the account is the one
  // the read at that block found entitled: it is served, and its pass is
  // dated with the block kept and never with the earlier one, so that the
  // date held for the token does not move back and an earlier holder behind
  // the new pass is still a failed read.
  //
  // Not for a contract account that is followed (`contractAccounts`): its
  // control would be read at the earlier block, and whoever controlled it
  // then would be served a pass. Such an account waits for its node to reach
  // the block kept. `ownKey`: the claim was signed by the account's own key.
  //
  // Where the read names no block, or nothing is kept, nothing can be
  // compared, and the request is served as its own read says.
  function foundThere(kept: Kept, account: Address, ownKey: boolean | undefined): boolean {
    const followed = (readController !== undefined || rotateOnReclaim) && ownKey !== true;
    return kept.found !== undefined && isAddressEqual(kept.found, account) && !followed;
  }
  // After a retirement: whether the read that retired found `account`
  // entitled in the holder's place, at a block after `block`. A record that
  // cannot be read says no.
  async function foundAfter(key: string, account: Address, block: bigint): Promise<boolean> {
    try {
      const after = await stores.passes.get(key);
      const kept = after === null ? undefined : keptOf(after);
      return kept?.found !== undefined && kept.block > block && isAddressEqual(kept.found, account);
    } catch {
      return false;
    }
  }
  function afterLoss(record: PassRecord, account: Address | undefined, block: bigint | undefined, ownKey: boolean | undefined, tokenId: string): bigint | undefined {
    const kept = keptOf(record);
    if (!kept || block === undefined || block >= kept.block) return block;
    if (account !== undefined && foundThere(kept, account, ownKey)) return kept.block;
    // Transient on a live chain, as in refuseIfBehind, and with the same
    // exception for a chain that was reset under a kept store.
    const message = `the request was read at block ${block}, before block ${kept.block} at which this pass was found lost; try again (if this chain was reset, its pass records must be reset with it)`;
    onError(new Error(message), { operation: "claim:behind", tokenId });
    throw new IssuerError("read_failed", message);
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
    await putMinted(next, await Promise.all(Object.values(next.downloads).map((seed) => keyring.digestOfSeed(seed))));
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
      if (dateHeld(stored, block)) await stores.passes.put(stored);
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

  // Date a record by a block its account was read as entitled at, unless it
  // is dated later already. Returns whether it changed; the caller writes it.
  function dateHeld(stored: PassRecord, block: bigint | undefined): boolean {
    if (block === undefined) return false;
    const dated = datedAt(stored);
    if (dated !== undefined && block <= dated) return false;
    if (!stored.datedByRead) {
      // Not below a block an earlier version stored: a node that far behind
      // can read the account as entitled from an earlier holding period, and
      // a pass dated there would be taken by the next node that is behind its
      // real issuance. Nor below the block of a transfer log that named the
      // account: the read would be of the state before that transfer.
      const stored0 = unmarkedBlock(stored);
      const reported = reportedBlock(stored);
      const floor = stored0 !== undefined && reported !== undefined ? (stored0 > reported ? stored0 : reported) : (stored0 ?? reported);
      if (floor !== undefined && block < floor) return false;
      // A block an earlier version left is not one a read was taken at: it
      // goes, so it is never tested against beside this one.
      delete stored.issuedAtBlock;
      delete stored.heldAtBlock;
      delete stored.reportedAtBlock;
    }
    stored.heldAtBlock = block.toString();
    stored.datedByRead = true;
    return true;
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
  // the same loss together act on it once. Across instances a store with
  // `replace` refuses the second write; on one without, two of them can both
  // act, and a loss written late can land over a claim made meanwhile.
  //
  // Both bindings. Under ERC-721 the same read can find that the token no
  // longer exists (a burn nobody reported, or a node that has not reached
  // the mint): that is tested the same way, and the pass is voided.
  //
  // "older" (see `verifiedLoss`, which `loseIfVerified` is without it): the
  // head named for the loss is before the block the pass is dated with. The
  // issuer can then tell that what it was answered is an earlier state of the
  // chain than one it holds. Nothing is taken, as before, and the request
  // that brought the read about is a failed read and no verdict on anybody
  // (Gated acquisition: "it SHOULD answer the request as `read_failed` and
  // not as `not_owner`"). Null where nothing can be compared: a pass with no
  // block, a reader that names no head.
  //
  // The block the loss was read at stays on the record, with the account
  // found entitled in the holder's place (see `keep`). Under ERC-721 that is
  // the owner at the head, which this function has read already, where one
  // more read at the same head finds the entitlement policy admits it.
  const losing = new Map<string, Promise<unknown>>();
  async function verifiedLoss(record: PassRecord, account: Address): Promise<"retired" | "dark" | "burned" | "older" | null> {
    const key = passRecordKey(record);
    const turn = (losing.get(key) ?? Promise.resolve()).then(() =>
      lookAgain(async () => {
        const t = token(record.tokenId);
        let burned = false;
        let head: bigint | undefined;
        let found: Address | undefined;
        if (typeof chain!.blockNumber === "function") {
          const dated = lossFloor(record);
          if (dated === undefined) return null;
          head = await chain!.blockNumber!();
          if (head < dated) return "older" as const;
          const owner = is1155 ? null : await chain!.ownerOf(t, head);
          if (!is1155 && owner === null) burned = true;
          else if ((await checkEntitlement(entitlement, { token: t, account, action: ACQUIRE_ACTION, reader: chain!, now: now(), blockNumber: head })).entitled) return null;
          else if (owner !== null && !isAddressEqual(owner, account)) {
            // Who is entitled in the holder's place, at this very block. A
            // read that fails leaves nobody kept, and the loss stands.
            try {
              if ((await checkEntitlement(entitlement, { token: t, account: owner, action: ACQUIRE_ACTION, reader: chain!, now: now(), blockNumber: head })).entitled) found = owner;
            } catch {
              // Nobody is kept.
            }
          }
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
          if (now === undefined) return null;
          if (head < now) return "older" as const;
        }
        const lostAt = head === undefined ? undefined : { block: head, ...(found ? { found } : {}) };
        if (burned) {
          await burnRecord(current, lostAt);
          return "burned" as const;
        }
        return lose(current, lostAt);
      }),
    );
    const settled = turn.catch(() => undefined);
    losing.set(key, settled);
    void settled.then(() => {
      if (losing.get(key) === settled) losing.delete(key);
    });
    return turn;
  }
  async function loseIfVerified(record: PassRecord, account: Address): Promise<"retired" | "dark" | "burned" | null> {
    const did = await verifiedLoss(record, account);
    return did === "older" ? null : did;
  }

  // Contract accounts (`contractAccounts.readController`). Who controls
  // `account`, read at `block` where one is named. Throws when it could not
  // be read.
  async function controlOf(account: Address, block?: bigint, claim = false): Promise<AccountControl> {
    const answer = await readController!(account, { ...(block === undefined ? {} : { blockNumber: block }), ...(claim ? { claim } : {}) });
    const { controller, owners, followed }: AccountControl = answer !== null && typeof answer === "object" ? answer : { controller: answer };
    if (controller !== null && (typeof controller !== "string" || !isAddress(controller, { strict: false }))) {
      throw new Error(`contractAccounts.readController returned neither an address nor null: ${String(controller)}`);
    }
    if (owners !== undefined && (!Array.isArray(owners.list) || !owners.list.every((o) => isAddress(o, { strict: false })) || !Number.isInteger(owners.threshold))) {
      throw new Error("contractAccounts.readController returned owners that are not a list of addresses and a threshold");
    }
    return { controller: controller === null || isAddressEqual(controller, zeroAddress) ? null : getAddress(controller), ...(owners ? { owners } : {}), ...(followed === false ? { followed } : {}) };
  }

  // What a claim by `account` is admitted under, read at the block the claim
  // was admitted at. Undefined without the option. The nonce is spent by now,
  // so the read is tried again like the admitting one, and a read that still
  // fails is a failed read, never a verdict.
  async function claimControl(account: Address, block: bigint | undefined, proven: boolean): Promise<AccountControl | undefined> {
    if (!readController) return undefined;
    try {
      // What a reader asks once per claim is asked for a proven claim only: a
      // visit of the public manifest is no claim by anybody.
      return await tryRead(() => controlOf(account, block, proven));
    } catch (error) {
      onError(error, { operation: "claim:controller" });
      throw new IssuerError("read_failed", "the controller of the claiming account could not be read");
    }
  }

  // The owners a pass was served under, if they were read for the account it
  // is issued to now.
  const ownersOf = (record: PassRecord) => (record.owners && record.lastIssuedTo && isAddressEqual(record.owners.of, record.lastIssuedTo) ? record.owners : undefined);

  // Whether a pass is under other control than when it was served: another
  // controller, or an owner who may have been served and could no longer
  // claim. Nothing is said about owners where none were stored: that pass was
  // served before they were read, and its next claim rotates it.
  //
  // Nor about a controller where none is held (`controller` absent: the pass
  // was served before a reader was set). The standard: "It compares each read
  // it takes with the read it holds, and where it holds none for an account
  // it compares nothing until after that account's next claim." So a link, a
  // download, a pass update and a holdings check find no change on such a
  // pass, and take nothing from a holder whose account never changed hands.
  // Through 0.8.1 it was refused on its next use and retired, once.
  // `atClaim`: the read is the one a claim by the account is admitted
  // under. That claim is where the read begins to be held, and it is served
  // as before: as a first claim, where the account turns out to have a
  // controller, since nothing says who controlled it when its URLs were
  // issued.
  function controlChange(record: PassRecord, fresh: AccountControl, atClaim = false): "controller" | "owners" | null {
    const held = atClaim || record.controller !== undefined;
    if (held && !sameController(record.controller, fresh.controller)) return "controller";
    const stored = ownersOf(record);
    return stored && ownersLost(stored, fresh.owners) ? "owners" : null;
  }

  // Store the owners a claim was read under: every claim is served the same
  // links, so it is all who are owners now. Nobody is lost by that. An owner
  // who left, or a threshold that was raised, has ended the pass before this
  // (see controlChange). Returns whether the record changed.
  //
  // They are stored with the block they were read at, in one write, under
  // both configurations: a list without its date would be compared with a
  // read from before it, and an owner who was just added would look lost.
  async function storeOwners(record: PassRecord, control: AccountControl | undefined, block: bigint | undefined): Promise<void> {
    // Not a list from before the one that is stored. (A claim with a proof
    // has caught up by now; a visit of the public manifest may not have.)
    const dated = datedAt(record) ?? unmarkedBlock(record);
    if (block !== undefined && dated !== undefined && block < dated) return;
    if (!control || !setOwners(record, control)) return;
    dateHeld(record, block);
    await stores.passes.put(record);
  }
  function setOwners(record: PassRecord, fresh: AccountControl): boolean {
    const before = JSON.stringify(record.owners);
    if (!fresh.owners || !record.lastIssuedTo) delete record.owners;
    else record.owners = { of: record.lastIssuedTo, list: [...fresh.owners.list], threshold: fresh.owners.threshold };
    return JSON.stringify(record.owners) !== before;
  }

  // A request other than a claim found an owner who was not there when the
  // pass was last served. They could claim it now, and may be shown it, so
  // they count from here on: the list that is there now is stored, with the
  // threshold it was found with. It is read again at a named head together
  // with the entitlement, since it dates the pass as a claim does. A lower
  // threshold alone brings nobody new and is not stored, also where the
  // read at the head no longer has the owner the request's read found. A
  // reader that names no head (a `blockTag` of "safe" or "finalized") has
  // no block to read at: the list is then stored as a claim stores it
  // there, undated. Where the read or the write fails nothing is taken from
  // anybody: the next request that finds them tries again.
  async function meetOwners(record: PassRecord, fresh: AccountControl): Promise<void> {
    const account = record.lastIssuedTo;
    if (!fresh.owners || account === null || record.dark || !bringsAnOwner(record, fresh)) return;
    try {
      await lookAgain(async () => {
        const at = await entitledAtHead(record.tokenId, account);
        if (at ? !at.entitled : !(await internals.entitled(record.tokenId, account, ACQUIRE_ACTION)).entitled) return;
        const control = await controlOf(account, at?.block);
        const current = await stores.passes.get(passRecordKey(record));
        if (!current || current.dark || current.lastIssuedTo === null || current.serial !== record.serial || !isAddressEqual(current.lastIssuedTo, account)) return;
        if (controlChange(current, control) || !bringsAnOwner(current, control)) return;
        await storeOwners(current, control, at?.block);
      });
    } catch (error) {
      onError(error, { operation: "owners:met", tokenId: record.tokenId });
    }
  }

  // Whether `fresh` lists an owner who is not among those stored with the
  // pass. False where none are stored: that pass's next claim stores them.
  function bringsAnOwner(record: PassRecord, fresh: AccountControl): boolean {
    const stored = ownersOf(record);
    if (!stored || !fresh.owners) return false;
    const known = new Set(stored.list.map((o) => o.toLowerCase()));
    return fresh.owners.list.some((o) => !known.has(o.toLowerCase()));
  }

  // `control`, and the block it is good at, for a claim of a pass that is
  // already issued to `account`. An account with owners is served the links
  // of a pass only in a state of the chain no older than the one that pass is
  // dated with: in an older one somebody who left since is an owner still.
  // (Another controller read there is refused as such: see refuseIfBehind.)
  // Claims seconds apart are admitted through nodes a block or two apart, so
  // one that is behind is not refused for it at once: its proof, the
  // entitlement and the control are read again at a head that has caught up.
  // A node that stays behind is a failed read.
  async function caughtUp(record: PassRecord, account: Address, proof: ClaimProof | undefined, block: bigint | undefined): Promise<{ block: bigint | undefined; control: AccountControl | undefined }> {
    const control = await claimControl(account, block, proof !== undefined);
    const asRead = { block, control };
    if (!control?.owners || !proof || block === undefined) return asRead;
    if (record.lastIssuedTo === null || !isAddressEqual(record.lastIssuedTo, account)) return asRead;
    const dated = datedAt(record) ?? unmarkedBlock(record);
    if (dated === undefined || block >= dated) return asRead;
    let now: { block: bigint; refused: "signature_invalid" | "not_owner" | null };
    try {
      now = await tryRead(async () => {
        const at = await readAtHead(token(record.tokenId), account, ACQUIRE_ACTION);
        if (!at || at.block < dated) throw new Error(`the claim was read at block ${at?.block ?? block}, behind block ${dated} that the current pass is dated with`);
        const valid = await verifier.verify({ address: account, message: proof.message, signature: proof.signature, blockNumber: at.block });
        return { block: at.block, refused: !valid ? "signature_invalid" : at.result.entitled ? null : "not_owner" };
      });
    } catch (error) {
      onError(error, { operation: "claim:behind", tokenId: record.tokenId });
      throw new IssuerError("read_failed", `the claim was read behind block ${dated} that the current pass is dated with; try again`);
    }
    if (now.refused) throw new IssuerError(now.refused, "the claim does not hold in the current state of the chain");
    return { block: now.block, control: await claimControl(account, now.block, true) };
  }

  // A claim that would take a pass away is held to the block the pass is
  // dated with: one read through a node that has not reached that block
  // says nothing about the pass (see recordIssuance).
  function refuseIfBehind(record: PassRecord, block: bigint | undefined, tokenId: string): void {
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
  }

  // A request found the account's controller changed. Like any loss, acting
  // on it costs the holder a card, and a node that lags answers from the
  // past: it would read the controller from BEFORE the claim that issued
  // this pass and take the new controller's pass away. So the change is
  // read again at a named head and acted on only when that head is at or
  // after the block the pass is dated with (see loseIfVerified, whose turn
  // per pass this shares).
  //
  // The pass is always retired, under both bindings and whatever
  // `lostEntitlement` says: the account still holds, so there is no holding
  // to wait for, and the card on the previous controller's device must not
  // come back to life for the next one.
  //
  // "older": the read that found the change is of an earlier state of the
  // chain than the pass, so there was none, and the request is a failed read
  // and not a refusal of the account.
  //
  // "unplaced": the read cannot be placed before or after the read that is
  // held. The reader names no head (a `blockTag` of "safe" or "finalized", a
  // ChainReader with no `blockNumber`), or the pass holds no block. Nothing
  // is retired on such a read. The standard: "there a claim's read that
  // finds a loss is acted on all the same, and a request on a capability URL
  // whose read finds a loss SHOULD be refused as `control_changed`, with
  // nothing retired on that read: the account's next claim acts on the loss
  // where its own read finds it." Through 0.8.1 a reader that names no head
  // was asked a second time and the pass retired on that; a node that lags
  // answers the second time as it did the first. It is still asked again,
  // so that one stray answer is a failed read and not a refusal.
  async function loseControlIfVerified(record: PassRecord, onRetired?: (written: PassRecord) => void): Promise<"retired" | "older" | "unplaced" | null> {
    const account = record.lastIssuedTo;
    if (!readController || account === null) return null;
    const key = passRecordKey(record);
    const turn = (losing.get(key) ?? Promise.resolve()).then(() => lookAgain(async () => {
      let head: bigint | undefined;
      if (typeof chain!.blockNumber === "function") {
        const dated = lossFloor(record);
        if (dated === undefined) return "unplaced" as const;
        head = await chain!.blockNumber!();
        if (head < dated) return "older" as const;
      }
      const fresh = await controlOf(account, head);
      if (!controlChange(record, fresh)) return "older" as const;
      if (head === undefined) return "unplaced" as const;
      const current = await stores.passes.get(key);
      if (!current || current.lastIssuedTo === null || current.serial !== record.serial || !isAddressEqual(current.lastIssuedTo, account)) return null;
      // Claimed again meanwhile, under the control that is there now.
      const change = controlChange(current, fresh);
      if (!change) return null;
      const floor = lossFloor(current);
      if (floor === undefined) return "unplaced" as const;
      if (head < floor) return "older" as const;
      // The head stays on the record, and no account: the account still
      // holds, and a claim on an earlier read would be signed by whoever
      // controlled it then (see `keep`).
      await rotateRecord(current, "transfer", null, undefined, undefined, change === "owners" ? "reset" : undefined, { block: head }, onRetired);
      return "retired" as const;
    }));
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
    delete record.lost;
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
    return lookAgain(async () => {
      const current = await stores.passes.get(passRecordKey(record));
      if (!current?.lastIssuedTo || !current.dark || current.serial !== record.serial) return false;
      const at = await entitledAtHead(current.tokenId, current.lastIssuedTo);
      if (at && !at.entitled) return false;
      // A head from before the block the pass went dark at is an earlier
      // state than the one in which the account was found short: it brings
      // nothing back, and the next check tries again.
      const kept = keptOf(current);
      if (at && kept && at.block < kept.block) return false;
      await revive(current, at?.block);
      return true;
    });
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
    const checked = new Set<string>();
    const check = async (account: Address): Promise<void> => {
      const record = await stores.passes.get(keyOf(id, account));
      // Never issued, or retired since: no pass of this account is out.
      if (!record || record.lastIssuedTo === null) return;
      checked.add(account.toLowerCase());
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
        return;
      }
      // Holding, but under another controller: the pass is not revived,
      // dated or refreshed on the previous controller's card. Retired where
      // a read at a named block bears the change out, as on a request.
      if (holds && readController) {
        let changed: boolean;
        let did: "retired" | null = null;
        try {
          const fresh = await controlOf(account);
          changed = controlChange(record, fresh) !== null;
          if (changed && (await loseControlIfVerified(record)) === "retired") did = "retired";
          // An owner who came since the last claim counts from here on.
          if (!changed) await meetOwners(record, fresh);
        } catch (error) {
          onError(error, { operation: "holdings:read", tokenId: id });
          failed.push(account);
          return;
        }
        if (changed) {
          if (did) summary.retired.push(account);
          return;
        }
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
        if (record.dark) return;
        let did: "retired" | "dark" | "burned" | null;
        try {
          did = await loseIfVerified(record, account);
        } catch (error) {
          onError(error, { operation: "holdings:read", tokenId: id });
          failed.push(account);
          return;
        }
        if (did === "retired" || did === "dark") summary[did].push(account);
      } else if (record.dark) {
        let back: boolean;
        try {
          back = await reviveIfHeld(record);
        } catch (error) {
          onError(error, { operation: "holdings:read", tokenId: id });
          failed.push(account);
          return;
        }
        if (back) summary.revived.push(account);
      } else if (!heldAtBlock) {
        // Holds now, did not at the block of the transfer. That block was
        // read, and stays on the record.
        if (retire) {
          await rotateRecord(record, "transfer", null, undefined, undefined, undefined, { block: opts.blockNumber! });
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
          // The pass's turn comes before a fresh read, and the read above
          // came before it: an update that takes the turn reads again.
          const turn = stored ? await signalTurn(stored) : "later";
          if (turn === null) await refresh(stored!, account);
          else if (turn !== "later") {
            const made = await madeInTurn(stored!, turn, false);
            if (made.failure) onError(made.failure.error, { operation: "update:read", tokenId: id });
          }
        }
      }
    };
    for (const account of wanted) await lookAgain(() => check(account));
    summary.checked = checked.size;
    if (failed.length > 0) {
      throw new IssuerError("read_failed", `the fresh entitlement read could not be taken for ${failed.join(", ")} on id ${id}; nothing changed for them`);
    }
    return summary;
  }

  // ERC-721: bring a token's pass up to date after a signal. A fresh read
  // first: a burn emits PassUpdate too, and a transfer no watcher has seen
  // yet must not push the new owner's state to the previous holder's pass.
  // "failed" when a read could not be taken (reported through onError):
  // nothing was rendered. `owed`: this update has the pass's turn (see
  // `madeInTurn`). The signal it is for moved `updatedAt`, and the record
  // is the one its turn was taken on a moment ago. A signal takes the turn,
  // or is put off, before its fresh read (see `signalTurn`).
  async function refreshToken(id: string, owed?: OwedTry): Promise<"none" | "updated" | "failed" | "burned" | "rotated"> {
    // updatedAt SHOULD change whenever PassUpdate is emitted for the token.
    let record = owed ? owed.turn.record : await touch(id);
    if (!record) return "none";
    // A migrated 0.2.x record is settled first (old serial superseded,
    // new serial minted), so the fresh content below goes to the new
    // pass and never to a pass that still shows dead links.
    record = await settle(record);
    const holder = record.lastIssuedTo;
    if (!holder) return "updated";
    const turn = owed ? undefined : await signalTurn(record);
    if (turn && turn !== "later") {
      const made = await madeInTurn(record, turn, false);
      if (!made.failure) return made.result as "none" | "updated" | "failed" | "burned" | "rotated";
      if (!made.failure.cut) throw made.failure.error;
      onError(made.failure.error, { operation: "update:read", tokenId: id });
      return "failed";
    }
    let owner: Address | null;
    let stillEntitled: boolean;
    try {
      owner = await chain!.ownerOf(token(id));
      stillEntitled = owner !== null && (await internals.entitled(id, holder, ACQUIRE_ACTION)).entitled;
    } catch (error) {
      onError(error, { operation: "update:read", tokenId: id });
      return "failed";
    }
    // Entitled, but under another controller: the content is not pushed to
    // the previous controller's card. Retired where a read at a named block
    // bears the change out, as on a request.
    if (owner !== null && stillEntitled && readController) {
      let changed: boolean;
      let did: "retired" | null = null;
      try {
        const fresh = await controlOf(holder);
        changed = controlChange(record, fresh) !== null;
        if (changed && (await loseControlIfVerified(record)) === "retired") did = "retired";
        // An owner who came since the last claim counts from here on.
        if (!changed) await meetOwners(record, fresh);
      } catch (error) {
        onError(error, { operation: "update:read", tokenId: id });
        return "failed";
      }
      if (changed) {
        // Not borne out: nothing is pushed either (see below).
        if (did && turn === "later") disarm(record);
        return did ? "rotated" : "updated";
      }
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
      if (did && turn === "later") disarm(record);
      return did === "burned" ? "burned" : did ? "rotated" : "updated";
    }
    await dateOnSight(record, holder);
    // Put off (owed already), or a signal the rate keeps nothing for.
    if (turn !== "later") await refresh(record, holder, owed);
    return "updated";
  }

  // ERC-1155: bring one account's pass up to date. A fresh read first, so
  // content is never pushed to an account that no longer holds. Throws when
  // the read could not be taken. `owed`: as for refreshToken, and so is the
  // turn a signal takes before its read.
  async function refreshAccount(id: string, account: Address, owed?: OwedTry): Promise<"none" | "updated" | "lost"> {
    const issued = (stored: PassRecord) => stored.lastIssuedTo !== null;
    const mine = owed ? owed.turn.record : await touch(keyOf(id, account), issued);
    if (!mine || !issued(mine)) return "none";
    const turn = owed ? undefined : await signalTurn(mine);
    if (turn && turn !== "later") {
      const made = await madeInTurn(mine, turn, false);
      if (made.failure) throw made.failure.error;
      return made.result as "none" | "updated" | "lost";
    }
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
      if (!(await loseIfVerified(mine, account))) return "updated";
      if (turn === "later") disarm(mine);
      return "lost";
    }
    // As in refreshToken: holding, but under another controller.
    if (readController) {
      const fresh = await controlOf(account);
      if (controlChange(mine, fresh)) {
        if ((await loseControlIfVerified(mine)) !== "retired") return "updated";
        if (turn === "later") disarm(mine);
        return "lost";
      }
      // An owner who came since the last claim counts from here on.
      await meetOwners(mine, fresh);
    }
    if (mine.dark) await reviveIfHeld(mine);
    else {
      await dateOnSight(mine, account);
      if (turn !== "later") await refresh(mine, account, owed);
    }
    return "updated";
  }

  // `contractAccounts.rotateOnReclaim`: whether the proven claimer is a
  // contract account. A read that fails is a failed read: the claim is not
  // answered as though the account were a plain one.
  //
  // A proven claim by the account the pass is already issued to rotates it
  // when the claimer is a contract account and nothing says its controller
  // is who it was: `rotateOnReclaim`, or `readController` answering null (a
  // contract account that reader does not know how to ask is never taken
  // for an account with no controller). A contract account is one whose
  // proof its own key did not sign, unless `isContractAccount` narrows it.
  //
  // Where the reader names owners, they are what says it: such an account is
  // followed, and its claims rotate nothing. Except the first one over a pass
  // that was served before its owners were read, since nothing says who they
  // were.
  async function reclaimRotates(record: PassRecord, account: Address, proof: ClaimProof | undefined, control: AccountControl | undefined): Promise<boolean> {
    if (!proof || proof.ownKey) return false;
    const unknown = control?.followed === false || (control?.owners ? !ownersOf(record) : control?.controller === null);
    if (!rotateOnReclaim && !unknown) return false;
    if (!isContractAccount) return true;
    try {
      return await tryRead(() => isContractAccount(account));
    } catch (error) {
      onError(error, { operation: "claim:account-kind" });
      throw new IssuerError("read_failed", "whether the claiming account is a contract account could not be read");
    }
  }

  // What the fresh read behind a verified proof says about a pass record, as
  // that record was read (see `IssuerInternals.observe`, which looks again).
  // `waited`: the judgement took chain reads of its own.
  //
  // ERC-721: one record for the token. ERC-1155: the proven account's own
  // record, and no other holder's: a record there is one account's, the set
  // of holders has no bound, and another account's balance says nothing of
  // this one's. What observes there is the account's own proof, link or
  // download, the holdings check, and a transfer log.
  async function judged(
    tokenId: string,
    record: PassRecord | null,
    read: { account: Address; entitled: boolean; action: string; block?: bigint; ownKey?: boolean },
  ): Promise<{ verdict: "read_failed" | "retired" | null; waited: boolean }> {
    const still = { verdict: null, waited: false } as const;
    if (!record) return still;
    const acted = (did: Awaited<ReturnType<typeof verifiedLoss>>) => ({ verdict: did === "older" ? ("read_failed" as const) : did ? ("retired" as const) : null, waited: true });
    if (record.lastIssuedTo !== null && !record.dark) {
      const holder = record.lastIssuedTo;
      const own = is1155 || isAddressEqual(holder, read.account);
      // The holder's own read that finds it entitled observes nothing new.
      if (own && read.entitled) return still;
      // A dated read from before the block held is an earlier state than
      // one this issuer has seen: no observation, and no verdict on the
      // account it refuses, which may have become entitled since. (An
      // account it admits is held to the same block where the route acts:
      // see refuseIfBehind.)
      const held = datedAt(record) ?? unmarkedBlock(record);
      if (read.block !== undefined && held !== undefined && read.block < held) return { verdict: "read_failed", waited: false };
      // A reader that names no head has only a second read to bear a loss
      // out, and a node that lags answers the second time as it did the
      // first: there another account's request retires nothing, as through
      // 0.8.1 (the standard: no observation where the issuer "cannot exclude"
      // an earlier state). So the holder's entitlement is not read for it
      // either: the answer could change nothing, and a read that failed
      // would fail the request. The holder's own request and a claim the
      // read admits still act.
      if (!own && typeof chain!.blockNumber !== "function") return still;
      try {
        if (own) {
          // A refusal for an action other than acquire may mean only that
          // the account is not entitled to that action: the pass is
          // touched only when it is not entitled to hold it either.
          if (read.action !== ACQUIRE_ACTION && (await internals.entitled(tokenId, read.account, ACQUIRE_ACTION)).entitled) return { verdict: null, waited: true };
        } else if ((await internals.entitled(tokenId, holder, ACQUIRE_ACTION)).entitled) {
          // Another account's request, and the holder is still entitled:
          // an owner and a delegate, or a stranger's refused proof.
          return { verdict: null, waited: true };
        }
        // The read shows the loss. It is acted on where a read at a named
        // head bears it out, as on the holder's own link (see
        // loseIfVerified), so a node that lags takes no pass through
        // somebody else's request either.
        return acted(await verifiedLoss(record, holder));
      } catch (error) {
        onError(error, { operation: "holdings:lost", tokenId });
        // The holder's entitlement could not be read, or a loss it showed
        // could not be placed (the head was not named, a read failed). For
        // an account the read admits on somebody else's pass that is no
        // go-ahead: its request is a failed read, as it is where the pass
        // is retired and the head cannot be named (below). That includes an
        // owner and a delegate who are both entitled, whenever the read of
        // the other one fails.
        return { verdict: read.entitled && !own ? "read_failed" : null, waited: true };
      }
    }
    // Issued to no one, or dark: the block kept is what this issuer holds.
    const kept = keptOf(record);
    if (!kept) return still;
    const served = read.entitled && foundThere(kept, read.account, read.ownKey);
    if (read.block !== undefined) return { verdict: read.block >= kept.block || served ? null : "read_failed", waited: false };
    // A signed action's read is taken at the reader's tag and names no
    // block. It is placed as a loss is: by a head named now, which a node
    // behind the block kept cannot name at or after it. The account found
    // at the block kept needs no placing.
    if (served || typeof chain!.blockNumber !== "function") return still;
    try {
      return { verdict: (await chain!.blockNumber()) < kept.block ? "read_failed" : null, waited: true };
    } catch {
      return { verdict: "read_failed", waited: true };
    }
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
    recordIssuance: (tokenId, account, admittedAt, proof) => lookAgain(async () => {
      if (is1155) {
        // One record per id and account, so a claim never touches another
        // holder's pass. The prover was just read as entitled. A record
        // with nobody issued (new, or retired since) makes this a first
        // claim: the links it holds were minted at creation or at the
        // retirement and nobody has seen them. A dark pass comes back.
        let mine = await loadOrCreate(tokenId, account);
        const { block, control } = await caughtUp(mine, account, proof, admittedAt);
        // Retired or dark since a read found the account short: a claim read
        // before that block is an earlier state, and brings nothing back.
        afterLoss(mine, undefined, block, proof?.ownKey, tokenId);
        // The same account under other control is another party: its pass is
        // retired as for a loss, and this is then a first claim.
        const change = control && mine.lastIssuedTo !== null ? controlChange(mine, control, true) : null;
        if (change) {
          refuseIfBehind(mine, block, tokenId);
          mine = await rotateRecord(mine, "transfer", null, undefined, undefined, change === "owners" ? "reset" : undefined);
        }
        if (mine.lastIssuedTo !== null && (await reclaimRotates(mine, account, proof, control))) {
          // A rotation takes the installed pass of whoever holds it now, so
          // it is held to the block that pass is dated with: a previous
          // controller answered by a node behind the change of control must
          // not take the pass the new controller claimed after it.
          refuseIfBehind(mine, block, tokenId);
          if (!mine.dark) {
            const fresh = await rotateRecord(mine, "owner_request", null, block, control);
            await heldAt(fresh, block);
            return fresh;
          }
          // A dark pass does not come back on the card that is out there:
          // it is retired, and this is a first claim.
          mine = await rotateRecord(mine, "transfer", null);
        }
        if (mine.lastIssuedTo !== null && !mine.dark) {
          await storeOwners(mine, control, block);
          await heldAt(mine, block);
          return mine;
        }
        // A dark pass under an issuer that now has capability links does
        // not come back on the same card: retire it, then a first claim.
        if (mine.dark && config.lostEntitlement === "retire") mine = await rotateRecord(mine, "transfer", null);
        const wasDark = mine.dark === true && mine.lastIssuedTo !== null;
        mine.lastIssuedTo = account;
        if (control) {
          mine.controller = control.controller;
          setOwners(mine, control);
        }
        // Dated by the block the claim was admitted at (see admitAtHead).
        if (wasDark) await revive(mine, block);
        else {
          delete mine.dark;
          delete mine.lost;
          dateIssuance(mine, block);
          await stores.passes.put(mine);
        }
        return mine;
      }
      const record = await loadOrCreate(tokenId);
      const { block, control } = await caughtUp(record, account, proof, admittedAt);
      if (record.lastIssuedTo === null) {
        // After a retirement the claim is held to the block kept, and the
        // account found there is served on an earlier read (see afterLoss).
        const dated = afterLoss(record, account, block, proof?.ownKey, tokenId);
        record.lastIssuedTo = account;
        if (control) {
          record.controller = control.controller;
          setOwners(record, control);
        }
        // Dated by the block the claim was admitted at (see admitAtHead), or
        // by the block kept where the claim was read before it.
        dateIssuance(record, dated);
        delete record.lost;
        await stores.passes.put(record);
        return record;
      }
      if (isAddressEqual(record.lastIssuedTo, account)) {
        // The account the pass is issued to, under another controller: the
        // token did not move, but another party now acts for the account.
        // That is a first claim like another account's: the URLs rotate
        // before the manifest is returned, and what the previous controller
        // holds stops resolving. Held to the same block test.
        const change = control ? controlChange(record, control, true) : null;
        if (change) {
          refuseIfBehind(record, block, tokenId);
          return rotateRecord(record, "claim", account, block, control, change === "owners" ? "reset" : undefined);
        }
        // No way to read the controller: every proven claim by a contract
        // account rotates (`contractAccounts.rotateOnReclaim`).
        if (await reclaimRotates(record, account, proof, control)) {
          // Held to the block the pass is dated with, as every claim that
          // takes a pass is (see the ERC-1155 branch above).
          refuseIfBehind(record, block, tokenId);
          const fresh = await rotateRecord(record, "owner_request", null, block, control);
          await heldAt(fresh, block);
          return fresh;
        }
        await storeOwners(record, control, block);
        await heldAt(record, block);
        return record;
      }
      // Another account's claim can take this pass (below), so it is held to
      // the same test as every other loss: the claimer's block must not be
      // behind the block the pass is dated with. A seller who claims through
      // a node that has not seen the sale is admitted at that node's head,
      // where the buyer does not hold yet; that says nothing about a pass
      // the buyer claimed after it.
      refuseIfBehind(record, block, tokenId);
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
      return rotateRecord(record, "claim", account, block, control);
    }),

    async holderOf(tokenId, account) {
      return (await stores.passes.get(keyOf(tokenId, account)))?.lastIssuedTo ?? null;
    },

    // ERC-1155: the prover's own record and no other holder's.
    rotateOnRequest: (tokenId, account, block, ownKey, acquires) =>
      lookAgain(async () => {
        const record = await loadOrCreate(tokenId, account);
        // Who holds the pass is taken from the record this rotation is
        // written over, and never from before the request's other reads: the
        // pass can change hands while they are in flight. An account that is
        // not its holder, and was not just read as entitled to acquire, is
        // read now. (Where the record changes during that read, the write
        // below is refused and all of this is looked at again.)
        if (account !== undefined && acquires !== true && !(record.lastIssuedTo !== null && isAddressEqual(record.lastIssuedTo, account))) {
          let entitled: EntitlementResult;
          try {
            entitled = await internals.entitled(tokenId, account, ACQUIRE_ACTION);
          } catch {
            throw new IssuerError("read_failed", "the fresh entitlement read could not be taken");
          }
          if (!entitled.entitled) throw new IssuerError("not_owner", "the account neither holds this pass nor is entitled to acquire it");
        }
        refuseIfBehind(record, block, tokenId);
        // A rotation of a pass that nobody holds supersedes nobody's card.
        // It is held to the block kept all the same: no request that rests
        // on a read from before it is answered as a success.
        afterLoss(record, account, block, ownKey, tokenId);
        return rotateRecord(record, "owner_request", null);
      }),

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
      await lookAgain(() => refreshAccount(normalizeTokenId(tokenId), account));
    },
    async settled(record, link) {
      const current = await stores.passes.get(passRecordKey(record));
      // A store may answer from a moment ago (an eventually consistent one
      // does for a minute): a record from before this one replaces nothing.
      // Under ERC-1155 such a store was never enough, since a pass that went
      // dark has to be seen.
      const older = !current || current.generation < record.generation || (current.serial === record.serial && current.lastIssuedTo === null);
      if (!is1155 && older) return "live";
      if (!current || current.lastIssuedTo === null || current.serial !== record.serial) return "replaced";
      if (!current.dark) {
        // The same card, and the link the request came in on is no longer
        // its link.
        const seedIn = (of: PassRecord) => (link!.kind === "action" ? of.links[link!.name] : of.downloads[link!.name]);
        return link && seedIn(current) !== seedIn(record) ? "replaced" : "live";
      }
      // The pass went dark while this request was rendering it live, and
      // the provider may have stored that live content. Say dark again, so
      // the last thing a provider holds for the serial is the dark pass.
      try {
        await notify(current, current.lastIssuedTo, false, "dark");
      } catch (error) {
        onError(error, { operation: "holdings:lost", tokenId: record.tokenId });
      }
      return "dark";
    },
    async lost(record) {
      if (record.lastIssuedTo === null || record.dark) return "not_owner";
      // A pass with no block to test against is not taken by a refused
      // request, under either binding (see loseIfVerified).
      try {
        return (await verifiedLoss(record, record.lastIssuedTo)) === "older" ? "read_failed" : "not_owner";
      } catch (error) {
        onError(error, { operation: "holdings:lost", tokenId: record.tokenId });
        return "not_owner";
      }
    },
    // ERC-721: one record for the token. ERC-1155: the proven account's own
    // record, and no other holder's: a record there is one account's, the
    // set of holders has no bound, and another account's balance says nothing
    // of this one's. What observes there is the account's own proof, link or
    // download, the holdings check, and a transfer log.
    async observe(tokenId, read) {
      const key = keyOf(tokenId, read.account);
      // What the judgement below rests on: who the pass is issued to, and
      // every block the record holds.
      const facts = (of: PassRecord | null) =>
        of === null ? null : JSON.stringify([of.serial, of.generation, of.lastIssuedTo, of.dark === true, of.issuedAtBlock, of.heldAtBlock, of.datedByRead === true, of.reportedAtBlock, of.lost]);
      for (let look = 1; ; look++) {
        let record: PassRecord | null;
        try {
          record = await stores.passes.get(key);
        } catch {
          // Left to the next read, as a loss that could not be acted on is.
          return null;
        }
        const seen = await judged(tokenId, record, read);
        // A refusal whose own observation retired the pass, where the read at
        // the head found this very account entitled in the holder's place:
        // the refusal was read at an earlier state than one the issuer holds
        // now (a buyer refused by a node behind the sale). A failed read, as
        // where an earlier request kept that block. Any other refused account
        // stays refused: the head was read after its refusal, and the two
        // reads of one request often straddle a block with neither behind.
        if (seen.verdict === "retired" && !read.entitled && read.block !== undefined && (await foundAfter(key, read.account, read.block))) return "read_failed";
        // Refused as a failed read, or acted on: both stand. So does a
        // judgement that waited on nothing: it is of the record as it is.
        if (seen.verdict !== null || !seen.waited) return seen.verdict;
        // The request goes on, and the judgement rests on a record that was
        // read before the judgement's own chain reads: a claim can have
        // landed while they were in flight. The route acts in its next step,
        // so the record is looked at once more here, and judged again where
        // it is no longer the record that was judged.
        let now: PassRecord | null;
        try {
          now = await stores.passes.get(key);
        } catch {
          return "read_failed";
        }
        if (facts(now) === facts(record)) return null;
        if (look >= LOOKS) return "read_failed";
      }
    },
    async controllerCheck(record) {
      const account = record.lastIssuedTo;
      if (!readController || account === null) return { changed: false, key: "-" };
      const fresh = await controlOf(account);
      const change = controlChange(record, fresh);
      if (!change) await meetOwners(record, fresh);
      return { changed: change !== null, key: `${fresh.controller?.toLowerCase() ?? "none"}${change === "owners" ? ":owners" : ""}` };
    },
    async relayerAuthority(tokenId, holder) {
      if (relayers.length === 0) return null;
      const t = token(tokenId);
      if (is1155) {
        for (const relayer of relayers) {
          if (isAddressEqual(relayer, holder)) return { relayer, as: "owner" };
          if (await chain!.isApprovedForAll!(t, holder, relayer)) return { relayer, as: "approved_for_all" };
        }
        return null;
      }
      // ERC-721 authority follows the owner, who is not always the account
      // the link acts for (a renter, a delegate).
      const [owner, approved] = await Promise.all([chain!.ownerOf(t), chain!.getApproved!(t)]);
      for (const relayer of relayers) {
        if (owner !== null && isAddressEqual(relayer, owner)) return { relayer, as: "owner" };
        if (isAddressEqual(relayer, holder)) return { relayer, as: "owner" };
        if (approved !== null && isAddressEqual(relayer, approved)) return { relayer, as: "approved" };
        if (owner !== null && (await chain!.isApprovedForAll!(t, owner, relayer))) return { relayer, as: "approved_for_all" };
      }
      return null;
    },
    async controllerLost(record) {
      let retired: { key: string; generation: number } | undefined;
      try {
        const did = await loseControlIfVerified(record, (written) => {
          retired = { key: passRecordKey(written), generation: written.generation };
        });
        if (did === "older") return { code: "read_failed" };
        return did === "retired" && retired ? { code: "control_changed", retired } : { code: "control_changed" };
      } catch (error) {
        onError(error, { operation: "controller:lost", tokenId: record.tokenId });
        // The record was retired before a later step (the old links, the
        // cards) threw: the request is answered as the retirement it made.
        return retired ? { code: "control_changed", retired } : { code: "read_failed" };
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
              outcome = await lookAgain(() => refreshAccount(id, account));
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
        let outcome: Awaited<ReturnType<typeof refreshToken>>;
        try {
          outcome = await lookAgain(() => refreshToken(id));
        } catch (error) {
          // One pass that keeps being written by others holds up no other.
          if (!(error instanceof IssuerError) || error.code !== "read_failed") throw error;
          onError(error, { operation: "update:read", tokenId: id });
          outcome = "failed";
        }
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

  const rotateStored = (key: string) =>
    lookAgain(async () => {
      const stored = await stores.passes.get(key);
      if (stored) await rotateRecord(stored, "owner_request", null);
    });

  const route = createRouter(internals);

  return {
    config,
    stores: given,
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
          await rotateStored(keyOf(id, a));
        }
        return;
      }
      await rotateStored(id);
    },
    onTransfer: (tokenId, from, to, blockNumber) => lookAgain(async () => {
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
      // The block of the log stays on the record, and no account: a log is
      // not a read (see `keep`). A log with no block keeps nothing, and the
      // seller behind the sale is then served as before 0.9.0.
      const lostAt = blockNumber === undefined ? undefined : { block: blockNumber };
      // A transfer to the zero address is a burn.
      if (isAddress(to, { strict: false }) && isAddressEqual(to as Address, zeroAddress)) {
        await burnRecord(record, lostAt);
        return true;
      }
      // Already issued to the recipient (the buyer's first claim beat the
      // indexer, or a self transfer): its links are the new owner's already.
      if (record.lastIssuedTo && isAddress(to, { strict: false }) && isAddressEqual(record.lastIssuedTo, to as Address)) return false;
      await rotateRecord(record, "transfer", null, undefined, undefined, undefined, lostAt);
      return true;
    }),
    onPassUpdate: internals.onPassUpdate,
    sendOwed,
    updatesSettled,
    checkHoldings,
    async capabilityLinksFor(tokenId, account) {
      if (is1155 && !account) throw new IssuerError("invalid_request", "capabilityLinksFor needs the account under the ERC-1155 binding");
      const key = keyOf(normalizeTokenId(tokenId), account);
      const record = await lookAgain(async () => {
        const stored = await stores.passes.get(key);
        return stored && settle(stored);
      });
      if (!record) return {};
      const untold = record.lastIssuedTo !== null && !record.dark ? (await syncSubjects(record, record.lastIssuedTo)).untold : [];
      const links = await linkUrls(record);
      for (const action of untold) delete links[action];
      return links;
    },
  };
}
