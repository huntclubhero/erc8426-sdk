import { getAddress, isAddress, type Address } from "viem";
import { ACQUIRE_ACTION, ROTATE_ACTION, isValidActionName, type TokenRef, type TokenStandard } from "@erc8426/core";

import {
  defaultClientKey,
  forwardedClientKey,
  memoryRateLimiter,
  proxyClientKey,
  trustedHeaderClientKey,
  unlimited,
  type ClientKeyFn,
  type RateLimitRule,
  type RateLimiter,
  type TrustedProxy,
} from "./rateLimit.js";
import type { RepeatStore } from "./repeat.js";

/// The two configurations the standard defines under Acquisition URLs.
///
///  - "public": the manifest is served to anyone. Its acquisition URLs are one
///    chain read away from anyone who can enumerate token ids, so they are
///    hygiene only and MUST NOT be treated as a proof of possession.
///  - "gated": the manifest is returned only to a request that carries a
///    verified control proof for the `acquire` action. Only here may an
///    acquisition URL (or a capability link) carry the possession role.
export type IssuerMode = "public" | "gated";

/// What an action's `execute` receives. It runs only after the floor (signed
///  path) or the capability conditions (capability path) have passed AND a
///  fresh entitlement read has named `account` as entitled.
export interface ActionContext {
  token: TokenRef;
  action: string;
  /// The entitled account: the proven signer on the signed path, the holder
  ///  the link was issued to on the capability path.
  account: Address;
  /// Which authorization path admitted the request.
  path: "signed" | "capability";
  /// The entitlement that admitted `account`, for example "owner", "rental"
  ///  or "delegate" (see entitlement.ts).
  via: string;
  /// The optional `params` member of the request body. Params are NOT covered
  ///  by the signature (a challenge binds token and action only), so use them
  ///  for choices that carry no authority, and keep the documented bound true
  ///  for every possible value on the capability path.
  params: unknown;
  /// Capability path, for an action with a `subject`: the subject the link
  ///  was minted for, from the issuer's own record of the link and not from
  ///  the request. The action acts on this and nothing else. Absent on the
  ///  signed path, where the request names what it concerns (in `params`,
  ///  which the signature does not cover).
  subject?: string;
  request: Request;
  /// Bump the token's `updatedAt` and push fresh content to installed passes.
  ///  Call it when the action changed state rendered on the pass.
  notifyUpdate(): Promise<void>;
}

/// What an action's `subject` is asked with.
export interface SubjectContext {
  token: TokenRef;
  /// The account the pass is issued to.
  account: Address;
  action: string;
}

export interface ActionDefinition<Result = unknown> {
  /// Human description, shown on the capability link confirm page.
  description: string;
  /// Make this action reachable through a capability link embedded in the
  ///  pass (The capability configuration). Default false: the action is only
  ///  reachable with a per-action signed challenge.
  capability?: boolean;
  /// The documented bound on the action's total effect under unlimited
  ///  repetition, including any value it moves. REQUIRED for a capability
  ///  action: "the implementation MUST document that bound". Example:
  ///  "Feeds the pet once per hour; costs nothing; cannot move tokens".
  bound?: string;
  /// Set true when the action transfers, burns or approves the token, or
  ///  changes who is entitled to it. Such an action MUST NOT be reachable
  ///  through a capability link, so config validation refuses the pair.
  transfersOrBurns?: boolean;
  /// For a capability action that concerns one of several things that open
  ///  and close (a proposal, a round, a sitting): name the one that is open
  ///  for this pass now, or null when none is. The action's link is then
  ///  minted for that one thing, is bound to it in the issuer's record, and
  ///  ENDS with it: once `subjectClosed` says that thing has closed, the
  ///  link resolves to nothing and the pass is given a link for the next
  ///  thing the next time it is rendered. A link that someone saw once
  ///  therefore stops working when the thing it was for closes, where a link
  ///  with no subject works for as long as the account holds.
  ///
  ///  This answer never ends a link. It says what a NEW link is minted for.
  ///  A node behind the opening of the newest thing names the one before it,
  ///  or none, and a link ended on that answer would be the holder's live
  ///  link deleted on one stale read. Requires `subjectClosed`.
  ///
  ///  Ending a link is not a rotation: the pass keeps its serial, its other
  ///  links and its acquisition URLs, and the next link is delivered to the
  ///  same installed pass. It does nothing for a copied pass, which is
  ///  pushed each new link like the original; rotation is the remedy there.
  ///
  ///  Called fresh on every render and on every use of the link; nothing is
  ///  cached. Return a short stable identifier (at most 128 characters). A
  ///  throw means it could not be told: the link is left as it is, a render
  ///  omits it, and a use of it answers 503. An answer that has not come
  ///  after `capability.subjectTimeoutMs` (default 5000) is given up the
  ///  same way. Requires `capability: true`.
  subject?(ctx: SubjectContext): string | null | Promise<string | null>;
  /// REQUIRED with `subject`: whether the thing a link was minted for has
  ///  closed, which is what ends the link. Answer true only when that thing
  ///  is known and its close has passed. Where it is not known (a node that
  ///  has not reached its opening reports nothing by that name), answer
  ///  false or throw: "not open" is not "closed". While this answers false
  ///  the link stays, whatever `subject` names meanwhile; when it answers
  ///  true the link ends and one is minted for what `subject` names, if
  ///  anything. A throw, or no answer within `capability.subjectTimeoutMs`,
  ///  means it could not be told: the link is left as it is, a render omits
  ///  it, and a use of it answers 503.
  subjectClosed?(ctx: SubjectContext & { subject: string }): boolean | Promise<boolean>;
  /// Apply the effect. Throw an `ActionError` to refuse with a chosen status;
  ///  the return value is sent back as `result` (keep it JSON serializable).
  ///  When a browser posted the confirm page's form, a string `message` on
  ///  the returned object is what the built-in result page shows the holder
  ///  (up to 280 characters, escaped), in place of "The action ran."
  execute(ctx: ActionContext): Result | Promise<Result>;
}

/// What a capability link confirm page is rendered from.
export interface LinkPageContext {
  token: TokenRef;
  action: string;
  description: string;
  bound: string;
  /// The URL the confirm page POSTs to (the link itself).
  postUrl: string;
  request: Request;
  /// The account the link was issued to, or null for a link not yet issued
  ///  to anyone. From the issuer's own record: no chain read is taken for a
  ///  GET, so this says who the link belongs to, not that they still hold.
  ///  A page can use it to show that account's public state (for example
  ///  that it has already acted).
  account: Address | null;
  /// For an action with a `subject`: the subject this link was minted for.
  ///  A GET takes no read, so this says what the link is for, not that the
  ///  subject is still open.
  subject?: string;
}

export interface CapabilityConfig {
  /// Operate the capability configuration: the gated configuration with
  ///  capability links standing in for check (1) on actions marked
  ///  `capability: true`. Requires mode "gated".
  enabled: boolean;
  /// How long an action's `subject` may take to answer, in milliseconds.
  ///  Default 5000. Subjects are asked for one pass at a time, so an answer
  ///  that never came would otherwise hold every later render, link use and
  ///  claim of that pass.
  subjectTimeoutMs?: number;
  /// Render the page a device shows when a pass link is opened (a GET). The
  ///  GET MUST stay side-effect free, so the page should POST to `postUrl`
  ///  on a user gesture. Defaults to a minimal built-in HTML page for
  ///  browsers and a JSON description otherwise.
  confirmPage?: (ctx: LinkPageContext) => Response | Promise<Response>;
  /// The address, or addresses, of the relayer that sends capability
  ///  actions on chain (the operator key `execute` signs with). When set,
  ///  the issuer reads, before every capability action, whether that address
  ///  is the owner of the token or approved for it (`ownerOf`,
  ///  `getApproved`, `isApprovedForAll`; ERC-1155: `isApprovedForAll` of the
  ///  holder), and refuses the action with 409 `relayer_has_authority` when
  ///  it is. A relayer with the holder's own authority is no longer held to
  ///  what an operator may do: on a contract that lets the owner or an
  ///  approved account act without the action's bound, the bound is gone,
  ///  and on any ERC-721 the relayer key can now move the token. A bearer
  ///  link must never act through such a key. The signed path is not
  ///  refused: there the holder signs for each action. Costs two chain
  ///  reads per capability action plus one for each address listed (three
  ///  for one relayer; ERC-1155: one for each address), and needs a chain reader with
  ///  `getApproved` and `isApprovedForAll` (`publicClient` provides them).
  ///  A read that cannot be taken is 503 `read_failed`.
  relayer?: Address | Address[];
}

/// Rate limits on the anonymous surface. Each endpoint family has one rule
///  (at most `limit` attempts per `windowSeconds`), keyed by client address
///  plus the token in the path, so one client cannot exhaust an endpoint for
///  everyone and one token's traffic cannot hide another's. Over the limit
///  the issuer answers 429 `{ "error": "rate_limited" }` with `Retry-After`.
export interface RateLimitConfig {
  /// Where counts live. Default `memoryRateLimiter()` (exact sliding window,
  ///  one process). Pass `kvRateLimiter(kv)` for one limit across instances,
  ///  or any `RateLimiter`.
  limiter?: RateLimiter;
  /// GET /:tokenId/challenge, keyed by client and token. Default 30 per 60 s.
  ///  Every request mints a nonce and a store write. `false` disables.
  challenge?: RateLimitRule | false;
  /// GET /:tokenId (the manifest), keyed by client and token. Default 60 per
  ///  60 s. A gated request costs a signature check and a chain read.
  manifest?: RateLimitRule | false;
  /// GET and POST /links/:link and GET /passes/:link, keyed by client and
  ///  link. Default 60 per 60 s. A POST costs a chain read and an action.
  capability?: RateLimitRule | false;
  /// POST /:tokenId/actions/:action, keyed by client and token. Default 30
  ///  per 60 s. Every presentation costs a parse and a signature check.
  action?: RateLimitRule | false;
  /// POST /:tokenId/rotate, keyed by client and token. Default 10 per 60 s.
  rotate?: RateLimitRule | false;
  /// A second bucket per family keyed by the client ALONE, with no token in
  ///  the key, so a client cannot start a fresh bucket for every token id or
  ///  link it names and mint nonces or chain reads without bound. Default
  ///  120 per 60 s per family. `false` disables it (the per-token buckets
  ///  stay).
  perClient?: RateLimitRule | false;
  /// The client identity a request is counted under. Default
  ///  `defaultClientKey`: the socket address the Node adapter recorded, and
  ///  nothing a client can send. Behind a proxy use `trustProxy`, or give
  ///  `forwardedClientKey(n)` or `trustedHeaderClientKey(name)` here. Return
  ///  null to count every unknown client together. Wins over `trustProxy`.
  clientKey?: ClientKeyFn;
  /// The proxy that fronts the issuer, by name or by the header it
  ///  overwrites or the number of X-Forwarded-For hops it appends. Sets
  ///  `clientKey` accordingly. REQUIRED behind any proxy, or every client
  ///  shares the proxy's bucket; and it must name the proxy that actually
  ///  sits in front, since a CDN header the platform passes through from the
  ///  client (`cf-connecting-ip` on Vercel) is spoofable and lets one client
  ///  rotate buckets or burn a victim's.
  trustProxy?: TrustedProxy | { header: string } | { forwardedHops: number };
}

export interface ResolvedRateLimitConfig {
  limiter: RateLimiter;
  challenge: RateLimitRule | false;
  manifest: RateLimitRule | false;
  capability: RateLimitRule | false;
  action: RateLimitRule | false;
  rotate: RateLimitRule | false;
  perClient: RateLimitRule | false;
  clientKey: ClientKeyFn;
}

/// Identical repeats answered with the first outcome (see repeat.ts). iOS
///  in-app browsers resend a POST the phone aborted, so without this every
///  tap on a pass link could run an action twice or meet `nonce_invalid`.
export interface RepeatConfig {
  /// How long after a request completes an identical repeat still gets its
  ///  outcome. Default 30 seconds.
  windowSeconds?: number;
  /// Where outcomes live. Default `memoryRepeatStore()` (one process). Pass
  ///  `kvRepeatStore(kv)` so instances share completed outcomes.
  store?: RepeatStore;
}

export interface ResolvedRepeatConfig {
  windowSeconds: number;
  /// Absent means the in-memory store, built by the issuer on its own clock.
  store?: RepeatStore;
}

/// The rate each pass is updated at (Pass Issuer requirements: "keep the
///  renders and pushes for each pass within a rate it documents, coalescing
///  signals that arrive faster, however many arrive and whoever causes
///  them"). A signal is a `PassUpdate` or `BatchPassUpdate` that names the
///  pass's token, an action's `notifyUpdate`, or, under the ERC-1155
///  binding, a transfer that changed its account's balance.
export interface UpdateRateConfig {
  /// The shortest time between two renders of one pass for a signal, in
  ///  whole seconds, from 1 to 86400 (a day). Default 10. The first signal
  ///  is rendered at once; signals that arrive inside the interval are
  ///  answered together by one render when it ends, which reads the state
  ///  as it is then, so the newest state always reaches the pass.
  intervalSeconds?: number;
  /// Push content that is the same as the last content pushed to the pass.
  ///  Default false: "A Pass Issuer SHOULD NOT push to a pass whose content
  ///  is unchanged". The issuer can only compare what it can see (what
  ///  `render` returned and what each provider's `pushInputs` adds), so set
  ///  this where what a pass shows changes with nothing there to say so,
  ///  art behind a fixed URL for example. The rate is kept either way. It
  ///  is a switch of its own because the two rules fail differently: the
  ///  rate can only make an update late, and this one can leave it out.
  pushUnchanged?: boolean;
  /// How long content that is the same as the last push stays unpushed, in
  ///  whole seconds, from 1 to 86400 (a day). Default 3600. Once the last
  ///  push is older than this, the pass's next update is pushed whatever
  ///  it renders. It is the bound on everything the comparison can get
  ///  wrong (a push that landed out of order, art that changed behind a
  ///  fixed URL, a message a platform has stopped showing): none of it
  ///  outlasts this, given a signal. It costs a pass whose signals change
  ///  nothing one push each time it passes.
  pushUnchangedAfterSeconds?: number;
  /// The longest one read, one render or one push of an update may take, in
  ///  whole seconds, from 1 to 600. Default 30. One that has not settled by
  ///  then is given up and reported, and the update is tried again later,
  ///  so a call that never answers holds neither its pass nor the passes
  ///  behind it. Raise it where a render is slower than that (art made on
  ///  demand): a render that is always given up never updates its pass.
  ///  Provider `pushInputs` shares the render's budget. If only those inputs
  ///  time out, the rendered content is pushed without comparison instead.
  timeoutSeconds?: number;
}

export interface ResolvedUpdateRateConfig {
  intervalSeconds: number;
  pushUnchanged: boolean;
  pushUnchangedAfterSeconds: number;
  timeoutSeconds: number;
}

export interface CorsConfig {
  /// "*" or an explicit allowlist of origins (scheme://host[:port]).
  origins: "*" | string[];
  maxAgeSeconds?: number;
}

/// Chains the issuer treats as mainnets when deciding whether to warn that
///  production mode is undetermined: Ethereum, Optimism, Polygon, Base,
///  Arbitrum One. Kept short on purpose; any other chain id is neither
///  assumed production nor test.
export const MAINNET_CHAIN_IDS: readonly number[] = [1, 10, 137, 8453, 42161];

export function isKnownMainnet(chainId: number): boolean {
  return MAINNET_CHAIN_IDS.includes(chainId);
}

export type IssuerEnvironment = "production" | "development";

export type LostEntitlementMode = "retire" | "dark";

export interface IssuerConfig {
  /// Whether this issuer is the real thing. "production" refuses every
  ///  setup that only works for one process or one session (today: the
  ///  in-memory store fallback); "development" allows them with a warning.
  ///  When set it decides; when left out, NODE_ENV=production means
  ///  production and any other NODE_ENV means development. When neither is
  ///  set and `chainId` is a known mainnet (MAINNET_CHAIN_IDS) the issuer
  ///  warns once that production mode is undetermined, because a guard keyed
  ///  on a variable nobody set protects nothing. Set it explicitly.
  environment?: IssuerEnvironment;
  /// Secret the capability and download link tokens are derived from (HMAC
  ///  over a random seed kept in the pass record), so that a read of the
  ///  store alone yields no usable link: the store holds seeds and token
  ///  digests, never a token. At least 32 bytes (`openssl rand -base64 32`),
  ///  the same on every instance, and rotated only when every link should
  ///  die at once. REQUIRED in production. Left out in development, the
  ///  issuer makes a random one and warns: links then stop resolving when
  ///  the process restarts.
  linkSecret?: string | Uint8Array;
  /// Verifier identity: the SIWE `domain` every challenge names and every
  ///  proof is checked against, for example "issuer.example". An authority,
  ///  with no scheme or path.
  domain: string;
  /// Absolute origin every emitted URL is built on, for example
  ///  "https://issuer.example". Emitted URLs never echo the request's Host.
  baseUrl: string;
  /// Path prefix the HTTP surface lives under. Default "/wallet-pass", so the
  ///  contract's passURI is `${baseUrl}/wallet-pass/${tokenId}`.
  basePath?: string;
  /// SIWE `URI` field. Default `${baseUrl}${basePath}/actions`, the shape of
  ///  the spec's worked example.
  uri?: string;
  /// The chain and contract this issuer serves. A proof is bound against
  ///  these, never against values supplied with a request.
  chainId: number;
  contract: string;
  mode: IssuerMode;
  /// The token standard of `contract`. Default "erc721". "erc1155" selects
  ///  the ERC-1155 binding, a WORKING DRAFT that can change: a pass per id
  ///  and holding account, entitlement by a fresh `balanceOf` against a
  ///  minimum (`minimumBalance()` is the default policy), the `erc1155`
  ///  CAIP-19 namespace in every challenge. Gated mode only for now.
  standard?: TokenStandard;
  /// ERC-1155 binding only: what happens to an account's pass when the
  ///  account is found below the minimum holding.
  ///  - "retire": its links and acquisition URLs are retired, the installed
  ///    pass is pushed as superseded, and the account leaves the issued set;
  ///    if it holds again, its next claim is a first claim with a new pass.
  ///    REQUIRED when any action is a capability action: there the link
  ///    stands in for the proof, the holder stopped guarding the card when
  ///    the balance left, and a return would revive every copy of it.
  ///  - "dark": only for an issuer whose every action takes a signed proof.
  ///    The acquisition URLs are still retired, but the installed pass
  ///    keeps its serial, is pushed with `dark` set so it says it is dark,
  ///    and comes back when the holding returns. A copy in someone else's
  ///    hands still cannot sign.
  ///  Default: "retire" with capability actions, otherwise "dark".
  lostEntitlement?: LostEntitlementMode;
  /// Lifetime of an issued challenge. Default 300.
  challengeTtlSeconds?: number;
  /// Nonce retention. Default twice the challenge lifetime, and never less
  ///  than it, so a late submission is refused precisely as
  ///  challenge_expired rather than as an unknown nonce. Single-use
  ///  consumption, not eviction, is what stops replay.
  nonceTtlSeconds?: number;
  /// Retry-After sent with every 503 read_failed. Default 5.
  retryAfterSeconds?: number;
  /// Pass-reachable actions, keyed by action name.
  actions?: Record<string, ActionDefinition>;
  capability?: CapabilityConfig;
  /// CORS for browser clients: a marketplace or wallet web app that fetches
  ///  the manifest and resolves a gated one from its own origin. Default:
  ///  none. With no `cors` the issuer sends no Access-Control headers and a
  ///  browser on another origin cannot read any response, which is what a
  ///  deployment whose only browser caller is its own site wants. To serve
  ///  browser clients on other origins, name them (`{ origins: [...] }`) or
  ///  say `{ origins: "*" }` explicitly. Until 0.3.0 the default was `"*"`,
  ///  which made every manifest, including a gated one resolved with a
  ///  stolen proof, readable cross-origin by any page; no cookies are
  ///  involved, so a wildcard is not a credential leak, but it is a decision
  ///  the operator should make rather than inherit. `false` is the same as
  ///  leaving it out and is kept for explicitness.
  cors?: CorsConfig | false;
  /// Largest BatchPassUpdate range walked id by id. Wider ranges are served
  ///  from the pass store's index when it has one. Default 10000.
  maxBatchRange?: number;
  /// Rate limits on the challenge, manifest and capability endpoints. On by
  ///  default with an in-process limiter and the defaults in
  ///  `RateLimitConfig`; `false` turns limiting off entirely.
  rateLimit?: RateLimitConfig | false;
  /// Answer an identical repeat of a POST (same link or nonce, same bytes)
  ///  with the first request's outcome instead of running it again or
  ///  refusing it. On by default with a 30 second window; `false` turns it
  ///  off, so every presentation is judged on its own.
  repeat?: RepeatConfig | false;
  /// The rate per pass. On by default: each pass is rendered for a signal
  ///  at most once per `intervalSeconds` (default 10), signals that arrive
  ///  faster are coalesced into one render at the end of the interval, and
  ///  content that is the same as the last content pushed to the pass is
  ///  not pushed again (`pushUnchanged: true` pushes it all the same). The
  ///  rate is kept for each pass (per token under ERC-721, per id and
  ///  account under ERC-1155), in the pass record, and is never a count: no
  ///  number of signals uses anything up. An update that was put off is
  ///  marked in the store beside the record (`PassStore.owe`), so any
  ///  instance can make it (`sendOwed`); on a pass store without that
  ///  ledger no rate is kept. The update that supersedes, retires or takes
  ///  dark a pass is outside the rate and is sent at once. `false` switches
  ///  all of it off: every signal renders and pushes, changed or not, as
  ///  0.5.3 and earlier did.
  updateRate?: UpdateRateConfig | false;
}

export interface ResolvedIssuerConfig {
  /// The explicit option, or what NODE_ENV implied, or "unknown" when
  ///  neither was set.
  environment: IssuerEnvironment | "unknown";
  /// The configured link secret as bytes, or null when none was given.
  linkSecret: Uint8Array | null;
  domain: string;
  baseUrl: string;
  basePath: string;
  uri: string;
  chainId: number;
  contract: Address;
  mode: IssuerMode;
  standard: TokenStandard;
  /// Resolved for every issuer; read only under "erc1155".
  lostEntitlement: LostEntitlementMode;
  challengeTtlSeconds: number;
  nonceTtlSeconds: number;
  retryAfterSeconds: number;
  actions: Record<string, ActionDefinition>;
  /// Names of the actions reachable through capability links. Empty unless
  ///  the capability configuration is enabled.
  capabilityActions: string[];
  capability: CapabilityConfig;
  cors: CorsConfig | false;
  maxBatchRange: number;
  rateLimit: ResolvedRateLimitConfig;
  repeat: ResolvedRepeatConfig | false;
  updateRate: ResolvedUpdateRateConfig | false;
}

/// An origin in its canonical serialization (lowercase scheme and host, no
///  default port, no path), or null for anything that is not an origin.
export function normalizeOrigin(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin === "null" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "" || url.password !== "") return null;
  return url.origin;
}

/// Thrown by `createIssuer` for a configuration the spec does not allow or
///  that cannot work. The message names the field and the rule.
export class IssuerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IssuerConfigError";
  }
}

const DOMAIN_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/i;

function positiveInt(name: string, value: number | undefined, fallback: number): number {
  const v = value ?? fallback;
  if (!Number.isSafeInteger(v) || v <= 0) throw new IssuerConfigError(`${name} must be a positive integer, got ${String(value)}`);
  return v;
}

/// Validate a configuration and fill defaults. Every refusal here is a rule
///  of the standard or a setup that would fail at the first request.
/// The environment the issuer runs in: the explicit option wins; NODE_ENV is
///  only the fallback when it is unset. Guarded so the issuer still runs
///  where there is no `process`.
export function resolveEnvironment(explicit: IssuerEnvironment | undefined): IssuerEnvironment | "unknown" {
  if (explicit !== undefined) {
    if (explicit !== "production" && explicit !== "development") {
      throw new IssuerConfigError(`environment must be "production" or "development", got "${String(explicit)}"`);
    }
    return explicit;
  }
  const nodeEnv = typeof process !== "undefined" ? process.env?.NODE_ENV : undefined;
  if (nodeEnv === undefined || nodeEnv === "") return "unknown";
  return nodeEnv === "production" ? "production" : "development";
}

export function resolveConfig(config: IssuerConfig): ResolvedIssuerConfig {
  const environment = resolveEnvironment(config.environment);
  let linkSecret: Uint8Array | null = null;
  if (config.linkSecret !== undefined) {
    if (typeof config.linkSecret === "string") linkSecret = new TextEncoder().encode(config.linkSecret);
    else if (config.linkSecret instanceof Uint8Array) linkSecret = config.linkSecret;
    else throw new IssuerConfigError("linkSecret must be a string or a Uint8Array");
    if (linkSecret.byteLength < 32) {
      throw new IssuerConfigError(`linkSecret must be at least 32 bytes (got ${linkSecret.byteLength}); generate one with "openssl rand -base64 32"`);
    }
  }
  if (typeof config.domain !== "string" || !DOMAIN_RE.test(config.domain)) {
    throw new IssuerConfigError(
      `domain must be a bare authority such as "issuer.example" or "localhost:8787" (no scheme, no path), got "${String(config.domain)}"`,
    );
  }

  let base: URL;
  try {
    base = new URL(config.baseUrl);
  } catch {
    throw new IssuerConfigError(`baseUrl must be an absolute URL such as "https://issuer.example", got "${String(config.baseUrl)}"`);
  }
  if (base.protocol !== "https:" && base.protocol !== "http:") {
    throw new IssuerConfigError(`baseUrl must be http or https, got "${config.baseUrl}"`);
  }
  if (base.search || base.hash) throw new IssuerConfigError("baseUrl must not carry a query or fragment");
  // Wallets and the SDK client refuse to sign a challenge whose domain is not
  // the origin serving it (the phishing check ERC-4361 expects), so a domain
  // that differs from baseUrl's host yields challenges nobody will sign.
  const domain = config.domain.toLowerCase();
  if (domain !== base.host.toLowerCase() && domain !== base.hostname.toLowerCase()) {
    throw new IssuerConfigError(
      `domain "${config.domain}" must match baseUrl's host "${base.host}": clients refuse to sign a challenge for a domain other than the one serving it`,
    );
  }
  const baseUrl = config.baseUrl.replace(/\/+$/, "");

  let basePath = config.basePath ?? "/wallet-pass";
  if (basePath !== "" && !basePath.startsWith("/")) {
    throw new IssuerConfigError(`basePath must start with "/", got "${basePath}"`);
  }
  basePath = basePath.replace(/\/+$/, "");

  if (!Number.isSafeInteger(config.chainId) || config.chainId <= 0) {
    throw new IssuerConfigError(`chainId must be a positive integer, got ${String(config.chainId)}`);
  }
  if (typeof config.contract !== "string" || !isAddress(config.contract, { strict: false })) {
    throw new IssuerConfigError(`contract must be an address, got "${String(config.contract)}"`);
  }
  if (config.mode !== "public" && config.mode !== "gated") {
    throw new IssuerConfigError(`mode must be "public" or "gated", got "${String(config.mode)}"`);
  }

  const standard = config.standard ?? "erc721";
  if (standard !== "erc721" && standard !== "erc1155") {
    throw new IssuerConfigError(`standard must be "erc721" or "erc1155", got "${String(config.standard)}"`);
  }
  if (standard === "erc1155" && config.mode !== "gated") {
    // A public ERC-1155 manifest is one per id, the same for every reader,
    // with no personal links. This draft of the issuer does not build it.
    throw new IssuerConfigError('standard "erc1155" requires mode "gated": the public configuration is not built for the ERC-1155 binding draft');
  }
  if (config.lostEntitlement !== undefined && config.lostEntitlement !== "retire" && config.lostEntitlement !== "dark") {
    throw new IssuerConfigError(`lostEntitlement must be "retire" or "dark", got "${String(config.lostEntitlement)}"`);
  }

  const challengeTtlSeconds = positiveInt("challengeTtlSeconds", config.challengeTtlSeconds, 300);
  const nonceTtlSeconds = positiveInt("nonceTtlSeconds", config.nonceTtlSeconds, challengeTtlSeconds * 2);
  if (nonceTtlSeconds < challengeTtlSeconds) {
    throw new IssuerConfigError(
      `nonceTtlSeconds (${nonceTtlSeconds}) must be at least challengeTtlSeconds (${challengeTtlSeconds}), or a live challenge could lose its nonce`,
    );
  }
  const retryAfterSeconds = positiveInt("retryAfterSeconds", config.retryAfterSeconds, 5);
  const maxBatchRange = positiveInt("maxBatchRange", config.maxBatchRange, 10_000);
  const rateLimit = resolveRateLimit(config.rateLimit);
  const repeat = resolveRepeat(config.repeat);
  const updateRate = resolveUpdateRate(config.updateRate);

  const capability: CapabilityConfig = config.capability ?? { enabled: false };
  if (capability.enabled && config.mode !== "gated") {
    // The capability configuration is "the gated configuration operated so
    // that the capability URL carries the possession role". A public
    // manifest is public data, so a link derived from it proves nothing.
    throw new IssuerConfigError('capability.enabled requires mode "gated": the capability configuration is only sound in the gated configuration');
  }

  const actions = config.actions ?? {};
  const capabilityActions: string[] = [];
  for (const [name, def] of Object.entries(actions)) {
    if (name === ACQUIRE_ACTION || name === ROTATE_ACTION) {
      throw new IssuerConfigError(`action name "${name}" is reserved: acquire and rotate have their own routes and always take a signed proof`);
    }
    if (!isValidActionName(name)) {
      throw new IssuerConfigError(`action name "${name}" is not valid in an action URN (letters, digits, ".", "_", "-", at most 64)`);
    }
    if (!def || typeof def.execute !== "function") throw new IssuerConfigError(`action "${name}" needs an execute function`);
    if (typeof def.description !== "string" || def.description.trim() === "") {
      throw new IssuerConfigError(`action "${name}" needs a description`);
    }
    if (def.subject !== undefined && typeof def.subject !== "function") throw new IssuerConfigError(`action "${name}": subject must be a function`);
    if (def.subjectClosed !== undefined && typeof def.subjectClosed !== "function") throw new IssuerConfigError(`action "${name}": subjectClosed must be a function`);
    if (def.subject && !def.subjectClosed) {
      throw new IssuerConfigError(
        `action "${name}" has a subject but no subjectClosed: a link ends when the thing it was minted for has closed, and only subjectClosed says so (a different answer from subject can come from a node that is behind, and ends nothing)`,
      );
    }
    if (def.subjectClosed && !def.subject) throw new IssuerConfigError(`action "${name}" has subjectClosed but no subject`);
    if (def.subject && !def.capability) {
      throw new IssuerConfigError(`action "${name}" has a subject but is not a capability action: a subject binds the action's capability link, and a signed request names what it concerns itself`);
    }
    if (!def.capability) continue;
    if (!capability.enabled) {
      throw new IssuerConfigError(`action "${name}" is marked capability but capability.enabled is not set`);
    }
    if (def.transfersOrBurns) {
      throw new IssuerConfigError(
        `action "${name}" transfers, burns or approves the token or changes entitlement, so it MUST NOT be reachable through a capability link; drop capability and use the signed path`,
      );
    }
    if (typeof def.bound !== "string" || def.bound.trim() === "") {
      throw new IssuerConfigError(
        `capability action "${name}" needs a documented bound: the effect under unlimited repetition MUST be bounded and the implementation MUST document that bound`,
      );
    }
    capabilityActions.push(name);
  }

  if (standard === "erc1155" && config.lostEntitlement === "dark" && capabilityActions.length > 0) {
    throw new IssuerConfigError(
      `lostEntitlement "dark" cannot be used with capability actions (${capabilityActions.join(", ")}): a capability link stands in for the proof, so a pass that carries one is retired when its account loses entitlement and never comes back`,
    );
  }
  const lostEntitlement: LostEntitlementMode = config.lostEntitlement ?? (capabilityActions.length > 0 ? "retire" : "dark");

  // No CORS unless asked for: a wildcard has to be written down.
  let cors: CorsConfig | false = config.cors === undefined ? false : config.cors;
  if (cors !== false) {
    if (cors.origins !== "*" && !Array.isArray(cors.origins)) {
      throw new IssuerConfigError('cors.origins must be "*" or an array of origins');
    }
    if (Array.isArray(cors.origins)) {
      // Normalized once here (lowercase scheme and host, default port
      // dropped), and the request's Origin is normalized the same way before
      // the comparison, so "HTTPS://App.Example:443" and "https://app.example"
      // are one origin.
      const normalized: string[] = [];
      for (const o of cors.origins) {
        const n = typeof o === "string" ? normalizeOrigin(o) : null;
        if (n === null || !/^[a-z][a-z0-9+.-]*:\/\/[^/]+$/i.test(o)) {
          throw new IssuerConfigError(`cors.origins entries must be origins (scheme://host[:port]) with no path, got "${String(o)}"`);
        }
        if (!normalized.includes(n)) normalized.push(n);
      }
      cors = { origins: normalized, maxAgeSeconds: cors.maxAgeSeconds ?? 600 };
    } else {
      cors = { origins: cors.origins, maxAgeSeconds: cors.maxAgeSeconds ?? 600 };
    }
  }

  return {
    environment,
    linkSecret,
    domain: config.domain,
    baseUrl,
    basePath,
    uri: config.uri ?? `${baseUrl}${basePath}/actions`,
    chainId: config.chainId,
    contract: getAddress(config.contract),
    mode: config.mode,
    standard,
    lostEntitlement,
    challengeTtlSeconds,
    nonceTtlSeconds,
    retryAfterSeconds,
    actions,
    capabilityActions,
    capability,
    cors,
    maxBatchRange,
    rateLimit,
    repeat,
    updateRate,
  };
}

export const DEFAULT_UPDATE_INTERVAL_SECONDS = 10;
/// The longest interval `updateRate` takes: a day. A pass that is updated
///  less often than that is not being kept current, and the timer an owed
///  update waits on cannot hold much more (2^31 ms, under 25 days).
export const MAX_UPDATE_INTERVAL_SECONDS = 86_400;
/// How long unchanged content stays unpushed by default: an hour (see
///  `UpdateRateConfig.pushUnchangedAfterSeconds`).
export const DEFAULT_PUSH_UNCHANGED_AFTER_SECONDS = 3_600;
/// The default limit on one read, render or push of an update (see
///  `UpdateRateConfig.timeoutSeconds`).
export const DEFAULT_UPDATE_TIMEOUT_SECONDS = 30;
const MAX_UPDATE_TIMEOUT_SECONDS = 600;

function resolveUpdateRate(config: UpdateRateConfig | false | undefined): ResolvedUpdateRateConfig | false {
  if (config === false) return false;
  if (config !== undefined && (typeof config !== "object" || config === null)) {
    throw new IssuerConfigError("updateRate must be { intervalSeconds, pushUnchanged, pushUnchangedAfterSeconds, timeoutSeconds } or false");
  }
  const seconds = (name: "intervalSeconds" | "pushUnchangedAfterSeconds" | "timeoutSeconds", fallback: number, most: number, mostIs: string) => {
    const value = positiveInt(`updateRate.${name}`, config?.[name], fallback);
    if (value > most) throw new IssuerConfigError(`updateRate.${name} must be at most ${most} (${mostIs}), got ${value}`);
    return value;
  };
  if (config?.pushUnchanged !== undefined && typeof config.pushUnchanged !== "boolean") throw new IssuerConfigError("updateRate.pushUnchanged must be true or false");
  return {
    intervalSeconds: seconds("intervalSeconds", DEFAULT_UPDATE_INTERVAL_SECONDS, MAX_UPDATE_INTERVAL_SECONDS, "a day"),
    pushUnchanged: config?.pushUnchanged ?? false,
    pushUnchangedAfterSeconds: seconds("pushUnchangedAfterSeconds", DEFAULT_PUSH_UNCHANGED_AFTER_SECONDS, MAX_UPDATE_INTERVAL_SECONDS, "a day"),
    timeoutSeconds: seconds("timeoutSeconds", DEFAULT_UPDATE_TIMEOUT_SECONDS, MAX_UPDATE_TIMEOUT_SECONDS, "ten minutes"),
  };
}

export const DEFAULT_REPEAT_WINDOW_SECONDS = 30;

function resolveRepeat(config: RepeatConfig | false | undefined): ResolvedRepeatConfig | false {
  if (config === false) return false;
  const c = config ?? {};
  if (c.store !== undefined && (typeof c.store.get !== "function" || typeof c.store.put !== "function")) {
    throw new IssuerConfigError("repeat.store must implement get() and put()");
  }
  return { windowSeconds: positiveInt("repeat.windowSeconds", c.windowSeconds, DEFAULT_REPEAT_WINDOW_SECONDS), ...(c.store ? { store: c.store } : {}) };
}

export const DEFAULT_RATE_LIMITS: Readonly<Record<"challenge" | "manifest" | "capability" | "action" | "rotate" | "perClient", RateLimitRule>> = {
  challenge: { limit: 30, windowSeconds: 60 },
  manifest: { limit: 60, windowSeconds: 60 },
  capability: { limit: 60, windowSeconds: 60 },
  action: { limit: 30, windowSeconds: 60 },
  rotate: { limit: 10, windowSeconds: 60 },
  perClient: { limit: 120, windowSeconds: 60 },
};

function rule(name: string, value: RateLimitRule | false | undefined, fallback: RateLimitRule): RateLimitRule | false {
  if (value === false) return false;
  if (value === undefined) return fallback;
  if (typeof value !== "object" || value === null) throw new IssuerConfigError(`rateLimit.${name} must be { limit, windowSeconds } or false`);
  return { limit: positiveInt(`rateLimit.${name}.limit`, value.limit, fallback.limit), windowSeconds: positiveInt(`rateLimit.${name}.windowSeconds`, value.windowSeconds, fallback.windowSeconds) };
}

function resolveRateLimit(config: RateLimitConfig | false | undefined): ResolvedRateLimitConfig {
  if (config === false) {
    return { limiter: unlimited, challenge: false, manifest: false, capability: false, action: false, rotate: false, perClient: false, clientKey: defaultClientKey };
  }
  const c = config ?? {};
  if (c.limiter !== undefined && typeof c.limiter.hit !== "function") throw new IssuerConfigError("rateLimit.limiter must implement hit()");
  if (c.clientKey !== undefined && typeof c.clientKey !== "function") throw new IssuerConfigError("rateLimit.clientKey must be a function");
  let clientKey: ClientKeyFn | undefined = c.clientKey;
  if (clientKey === undefined && c.trustProxy !== undefined) {
    const tp = c.trustProxy;
    try {
      if (typeof tp === "string") clientKey = proxyClientKey(tp);
      else if (typeof tp === "object" && tp !== null && "header" in tp) clientKey = trustedHeaderClientKey(tp.header);
      else if (typeof tp === "object" && tp !== null && "forwardedHops" in tp) clientKey = forwardedClientKey(tp.forwardedHops);
      else throw new Error(`rateLimit.trustProxy must be a proxy name, { header }, or { forwardedHops }`);
    } catch (e) {
      throw new IssuerConfigError((e as Error).message);
    }
  }
  return {
    limiter: c.limiter ?? memoryRateLimiter(),
    challenge: rule("challenge", c.challenge, DEFAULT_RATE_LIMITS.challenge),
    manifest: rule("manifest", c.manifest, DEFAULT_RATE_LIMITS.manifest),
    capability: rule("capability", c.capability, DEFAULT_RATE_LIMITS.capability),
    action: rule("action", c.action, DEFAULT_RATE_LIMITS.action),
    rotate: rule("rotate", c.rotate, DEFAULT_RATE_LIMITS.rotate),
    perClient: rule("perClient", c.perClient, DEFAULT_RATE_LIMITS.perClient),
    clientKey: clientKey ?? defaultClientKey,
  };
}
