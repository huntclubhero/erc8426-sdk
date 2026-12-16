# @erc8426/issuer

The server side of [ERC-8426](https://eips.ethereum.org/EIPS/eip-8426), the Wallet Pass Extension for NFTs. It issues challenges, enforces the two-check authorization floor, serves public and gated pass manifests, runs capability links, and rotates every URL on transfer, on a new owner's first claim, and on the owner's request.

It is built on the WHATWG Fetch API (`Request` in, `Response` out), so one handler runs in Next.js route handlers, Hono, Bun, Deno, Cloudflare Workers and Node. Runtime dependencies: `@erc8426/core` and the `viem` peer. Nothing else.

```sh
npm install @erc8426/issuer @erc8426/core viem
```

## Quickstart

```ts
// issuer.ts
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { createIssuer } from "@erc8426/issuer";

export const issuer = createIssuer({
  domain: "pets.example",               // verifier identity (SIWE domain)
  baseUrl: "https://pets.example",      // every emitted URL is built on this
  chainId: 8453,
  contract: "0xYourCollection",
  mode: "gated",                        // or "public"
  publicClient: createPublicClient({ chain: base, transport: http(process.env.RPC_URL) }),
  providers: [applePasses, googlePasses], // from @erc8426/apple and @erc8426/google
  render: ({ token, serial, links }) => ({
    serial,
    organizationName: "Pets",
    description: `Pet #${token.tokenId}`,
    title: "Pet",
    links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })),
  }),
  capability: { enabled: true },
  actions: {
    feed: {
      description: "Feed your pet",
      capability: true,
      bound: "Feeds at most once per hour. Moves no tokens and no value.",
      execute: async ({ token, account }) => relayer.feed(token.tokenId),
    },
  },
});
```

Point the contract's `passURI(tokenId)` at `issuer.passUri(tokenId)`, which is `${baseUrl}/wallet-pass/${tokenId}` by default.

### Next.js (App Router)

```ts
// app/wallet-pass/[...path]/route.ts
import { issuer } from "@/issuer";

export const GET = issuer.handler;
export const POST = issuer.handler;
export const HEAD = issuer.handler;
export const OPTIONS = issuer.handler;
```

### Hono (Bun, Deno, Workers, Node)

```ts
import { Hono } from "hono";
import { issuer } from "./issuer";

const app = new Hono();
app.all("/wallet-pass/*", (c) => issuer.handler(c.req.raw));
export default app;
```

### Express

```ts
import express from "express";
import { expressMiddleware } from "@erc8426/issuer";
import { issuer } from "./issuer";

const app = express();
app.use(expressMiddleware(issuer)); // serves /wallet-pass/*, calls next() for anything else
app.listen(3000);
```

Plain Node: `http.createServer(toNodeHandler(issuer))`.

## HTTP surface

All under `basePath` (default `/wallet-pass`). Every response carries `Cache-Control: no-store`.

| Route | Purpose |
| :- | :- |
| `GET /:tokenId` | The manifest. Public: served to anyone. Gated: 401 `{ error: "proof_required", challenge }` without a proof, the manifest with a valid `acquire` proof in `Wallet-Pass-Proof` / `Wallet-Pass-Signature` (the pre-0.3.0 `X-` names are still read; the new name wins when both are sent). Served as `application/json` with `version: 1`. |
| `GET /:tokenId/challenge?address=&action=` | A fresh ERC-4361 challenge. `action` defaults to `acquire`. 400 on a missing or invalid address or an unknown action. |
| `POST /:tokenId/actions/:action` | Signed action. Body `{ message, signature, params? }` (or the proof headers). |
| `POST /:tokenId/rotate` | Rotate on a signed `rotate` proof from the holder of record (or an account entitled to acquire). Answers `{ ok, rotated }` only, never the manifest: the holder re-adds the new pass with an acquire proof. |
| `GET /links/:link` | Describe a capability link. No side effects: a confirm page for browsers, JSON otherwise. Every link page answer (and the result page of a form POST) carries `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, `Referrer-Policy: no-referrer` and `Content-Security-Policy: frame-ancestors 'none'` (`LINK_PAGE_HEADERS`); a custom `confirmPage` gets them too, keeping its own CSP directives. |
| `POST /links/:link` | Perform a capability link's action. |
| `GET /passes/:link` | Download a pass file from a file provider (Apple `.pkpass`). `HEAD` answers the same headers with no body. |

Refusals carry the `error` codes of the spec's refusal table (Refusal responses), with the listed status. 401s always carry a `challenge` member; 429 and 503 carry `Retry-After`.

| `error` | Status | When | Retry |
| :- | :- | :- | :- |
| `invalid_request` | 400 | Malformed request: a bad token id or `address`, a mixed proof header pair, a signature that is not hex or past the size bound, a body that is not JSON | After correcting it |
| `invalid_message` | 400 | The presented message is not a parseable challenge, or exceeds the size bound (a proof header that is not base64url, or past the size bound, included) | Fresh challenge |
| `domain_mismatch` | 400 | The challenge names another verifier | Fresh challenge |
| `binding_mismatch` | 400 | The proof or link does not bind this exact token and action | Fresh challenge |
| `unknown_action` | 400 | The action is not registered (SDK code, outside the table) | No |
| `proof_required` | 401 | No control proof was presented | Fresh challenge |
| `nonce_invalid` | 401 | Unknown or already spent nonce | Fresh challenge |
| `challenge_expired` | 401 | Expiration Time has passed | Fresh challenge |
| `not_yet_valid` | 401 | Not Before is in the future | Fresh challenge |
| `signature_invalid` | 401 | The signature is not valid for the claimed account. That includes a hex string no verifier can decode (`0x`, an odd number of digits, a wrong length): only a value that is not `0x`-prefixed hex is a malformed request | Fresh challenge |
| `not_owner` | 403 | A verified proof from an account that is not entitled (fresh read). Reserved: nothing else answers 403. Not where the issuer can tell that the read is from before a block it holds for the pass: that is `read_failed` | No |
| `unknown_capability` | 404 | The capability URL, download link, token or route does not resolve, for example after rotation, also one that was retired while the request's read was in flight | No |
| `method_not_allowed` | 405 | Wrong method (SDK code) | No |
| `insufficient_balance` | 409 | An account the token controls holds less than the action spends (raise it from an action with `ActionError`) | After funding |
| `control_changed` | 409 | A link or a download found that control of the account has changed, and the account still holds the token (`contractAccounts.readController`). Carries a `message` for a person. The code of the standard's revised text (not yet in the published Draft, nor in core's list): `@erc8426/client` reports it as `action_refused` with `serverCode: "control_changed"` | With the URLs the account's next claim is served |
| `rate_limited` | 429 | Too many attempts for this client, token or action | After `Retry-After` |
| `action_failed`, `internal_error` | 500 | The action threw, or the issuer did (SDK codes) | Later |
| `read_failed` | 503 | The fresh entitlement read could not be taken, or was taken at a block before one the issuer holds for the pass (a node that lags; from 0.9.0 also the seller behind the sale after its pass was retired) | After `Retry-After`, with a fresh challenge |

The client and `isWalletPassErrorCode` still accept the 0.2.x names `malformed_proof`, `invalid_address`, `invalid_token` (now `invalid_request`) and `link_invalid`, `not_found` (now `unknown_capability`); the issuer no longer emits them.

## CORS

Off unless configured. With no `cors` the issuer sends no `Access-Control` headers, so a page on another origin cannot read the manifest, a challenge or a refusal, which is right when the only browser caller is your own site. A browser-based marketplace or wallet on another origin needs `cors: { origins: ["https://market.example"] }` (compared after normalization, so case and a default port do not matter; echoed per request, with `Vary: Origin`; `Retry-After` and `X-Wallet-Pass-Repeat` are exposed) or an explicit `cors: { origins: "*" }`. The preflight admits the two proof headers. Until 0.2.x a wildcard was the silent default.

## Security model

| Spec requirement | What closes it here |
| :- | :- |
| Transfer window (a sold token keeps acting) | Check (2): a fresh entitlement read on every action, manifest, link and download. Nothing is cached. |
| Forwarding (a leaked pass or URL, unchanged owner) | Check (1): a signature over a verifier-issued challenge on the signed path. On the capability path this is the disclosed residual, bounded by the documented `bound` and remedied by `POST /:tokenId/rotate`. |
| Replay | Single-use nonce, spent atomically before any other check (`getDel` on shared stores). |
| Stale proof | `Expiration Time` checked against the verifier's clock, capped at the expiry the verifier issued. `Not Before` honoured. An `Issued At` in the past is accepted (one well ahead of the verifier's clock is not): the nonce and the expiry stored with it bound a proof, not that date. |
| Cross-verifier reuse | SIWE `domain` must equal `config.domain`. |
| Proof for another action or token | Exact binding: chain id, CAIP-19 token and action URN compared with the verifier's own config and with what the nonce was issued for, never with request values. |
| Acquire proof used as an action, or vice versa | `acquire` and `rotate` are reserved; the action route refuses them and the manifest refuses anything but `acquire`. |
| Contract accounts | With `publicClient`, a signature verifies by key recovery first, then by asking a deployed account directly (ERC-1271); only an account with no code goes through the ERC-6492 validator. A check the chain could not answer is 503 `read_failed`, never `signature_invalid`. |
| Previous controller's URLs after a contract account changes hands | Opt in with `contractAccounts.readController`: `erc6551Controller` is the reader for token bound accounts, also where the token such an account is bound to sits in a Safe, `contractAccountController` is the reader for those and for a Safe that holds the pass-bearing token itself, and a contract account of any other kind is followed by neither, so each proven claim by it rotates its pass unless a reader of your own follows it (see "Contract accounts whose controller changes" in `docs/security.md`). |
| Failed read reported as a refusal | Reads throw on failure; the issuer answers 503, and 403 means only "not entitled". |
| Previous owner's URLs after transfer | Rotation on an observed transfer (`onTransfer`, watcher), on the new owner's first claim, or on the issuer's own fresh read that finds the holder no longer entitled, whichever comes first. From 0.9.0, with a reader that names its head, that read is taken on any account's signed request (ERC-721), not only on the holder's own. The previous pass is pushed as voided. |
| The seller served again through a node behind the sale | A retired pass keeps the block it was lost at (`PassRecord.lost`): a claim, a rotation request or a signed action read before it is 503 `read_failed`, except for the account found entitled at that block. A refusal on a read from before a block the issuer holds is 503 too, never 403. See "A read from before a block the issuer holds" in `docs/security.md`, with what it does not cover. |
| Leaked URL or pass under an unchanged owner | Rotation on the owner's signed request (a MUST in the capability configuration). It mints a new serial and pushes the old one as voided with no links, so a forwarded .pkpass or shared Google object refreshes into a dead card and never receives the new links. |
| Rotate used to take a pass | The rotate route never returns the manifest, never changes the holder of record, and requires the holder of record or an account entitled to acquire, judged on the record the rotation is written over, so an owner excluded by an exclusive rental cannot disturb the renter's pass. Where the pass is issued to another account that is no longer entitled (the buyer rotates before it claims), that pass is retired and the record is issued to no one, with a reader that names its head; with one that names no head the record stays with that account until the buyer's claim. |
| Unbounded pre-auth input | Bodies are read with a running byte count and cut at 64 KiB (`MAX_BODY_BYTES`), in the fetch handler and the Node adapter alike; oversized proof headers and token ids are refused before parsing. |
| A revert read as a burn | Only a nonexistent-token revert (`ERC721NonexistentToken`, or the OpenZeppelin 4 strings) or a zero owner means "no owner". Any other revert (a paused contract) is `read_failed`, never a burn. |
| Guessable links | 256-bit link tokens derived with `linkSecret` from a random seed, bound server-side to one token and one action or format. Serials are random. |
| A store read yielding live links | The store holds seeds and token digests, never a token: link records are keyed by SHA-256 of the token, and the token is `HMAC(linkSecret, seed)`, computed at render time and on lookup. A dump of the KV is useless without the secret, which lives in the environment, not the store. |
| Capability link reaching a dangerous action | Config validation refuses capability actions without a documented `bound`, flagged `transfersOrBurns`, or outside the gated configuration. |
| Prefetching crawlers triggering actions | `GET` on a link never executes or reads; only `POST` does. |

The capability configuration is weaker than a per-action signature by design. Read the spec's section on it before enabling `capability`.

## Entitlement

The default is `ownerOnly()`. Extensions, all read fresh on every request:

```ts
import { anyOf, delegateRegistry, rental4907 } from "@erc8426/issuer";

createIssuer({ ...config, entitlement: anyOf(rental4907(), delegateRegistry()) });
```

- `rental4907({ exclusive = true, actions?, expiry = "contract" })`: an active ERC-4907 user is entitled, and by default exclusive of the owner (and everyone else) for covered actions. An expired rental falls back to the owner. The rental ends by the contract's own answer (`userOf` is zero once `userExpires` has passed by block time), not by the issuer's clock; `expiry: "clock"` adds the clock test for a contract that keeps answering the user after expiry. The first fresh read that finds the renter no longer entitled (a tap on a link, a download, the renter's own proof, a `PassUpdate`, and from 0.9.0, with a reader that names its head, any other account's signed claim, action or rotation request) is the issuer observing the end of the rental: the renter's links and acquisition URLs are retired by it and the installed pass is told, so a later rental of the same token to the same account gets a new pass and does not wake the old links.
- `delegateRegistry({ registry?, rights? })`: delegate.xyz v2 delegates of the current owner are entitled in addition to the owner. Because delegation is additive, a delegate's claim does not void the owner's pass: while the holder of record is still entitled, another entitled account shares that pass (same serial, same links, acting on the holder's entitlement). The residual: revoking a delegation does not retire links the delegate already holds from the owner's pass; the owner rotates on request to cut them off, then re-adds the pass. (Where the pass is issued to the delegate itself, because it claimed first, the next signed request by anyone finds the delegation revoked and retires that pass, with a reader that names its head; with one that names no head, as through 0.8.1.)
- `anyOf(...)` precedence: any veto (an exclusive rental) wins, otherwise the first allow, otherwise refused.

## Issuer identity (optional)

The manifest may say who signs the passes, so a client can compare it with the pass it acquires. Set `manifestIssuer` and every manifest carries it as `issuer`:

```ts
createIssuer({
  ...config,
  manifestIssuer: {
    apple: { teamIdentifier: "A1B2C3D4E5", passTypeIdentifier: "pass.example.card" },
    google: { issuerId: "3388000000012345678" },
  },
});
```

Use the identifiers your providers sign with. If the contract implements the issuer identity commitment (`IERC721WalletPassIssuer`, `supportsInterface(0x470be7e9)`), the standard makes this member REQUIRED and equal, member for member, to what `passIssuer()` returns. The issuer does not read the contract: keep the two equal yourself, change them together on a migration, and let `@erc8426/conformance` check it (`manifest.issuer-commitment`). A shape that is not the standard's is refused at startup.

## Chain events

Rotate on transfer and push updates either from a live subscription:

```ts
import { watchPassUpdates, watchTransfers } from "@erc8426/issuer";

watchTransfers({ client: publicClient, issuer });
watchPassUpdates({ client: publicClient, issuer });
```

or from an indexer webhook (Alchemy, QuickNode, Goldsky):

```ts
await issuer.onTransfer(tokenId, from, to, log.blockNumber);
await issuer.onPassUpdate(fromTokenId, toTokenId); // inclusive range
```

Pass the log's block where you have it. A log from the block the current pass is dated with, or an earlier one, is then set aside: a seller who bought back and claimed again does not lose the new pass to the log of the first sale, delivered late. And the block stays on the retired pass (0.9.0): the seller who claims through a node that has not reached the sale is then 503 `read_failed`, and not served new URLs. Without the block every log acts, and nothing is kept.

`onPassUpdate` renders and pushes within the rate per pass (next section): a pass it puts off is marked as owed an update, in the store beside its record, before the call returns. On a host with no long-running process, call `issuer.sendOwed()` from a cron.

A lagging watcher degrades hygiene, never authorization: the fresh read refuses the previous owner's links until rotation catches up.

Burns. A burn emits both `Transfer` to the zero address and `PassUpdate`, so either hook may see it first. `onTransfer(id, from, zeroAddress)` treats it as a burn, and `onPassUpdate` takes a fresh `ownerOf` read before rendering and treats a token with no owner the same way. Either way the holder's installed passes are pushed as voided and every link and download is retired, and `render` is never called for the dead token (it would read a token that no longer exists). Pass `renderBurned` to choose what the voided card says. `onPassUpdate` also rotates when the read finds the token held by someone the pass was not issued to (a transfer no watcher has seen), so it never pushes a new owner's state to the previous holder's pass. Only a nonexistent-token revert or a zero owner counts as burned; any other revert is a failed read. A read that cannot be taken is reported through `onError` and `onPassUpdate` throws `IssuerError` `read_failed` after processing the rest of the range; nothing is rendered for that token then, and with the rate on (next section) the update is tried again later.

## Rate per pass

A signal says a pass may have changed: a `PassUpdate` or `BatchPassUpdate` that names its token, an action's `notifyUpdate`, or, under the ERC-1155 binding, a transfer that changed its account's balance. Each one costs the issuer a render and a push for every pass it concerns, and the contract decides who can cause one. So the issuer keeps the renders and pushes of each pass within a rate, as the spec asks (Pass Issuer requirements), and this is the rate it documents:

- **One update per pass per `updateRate.intervalSeconds`, default 10** (whole seconds, a day at most). The first signal is rendered at once. A signal that arrives less than the interval after the pass's last render is put off: every signal that arrives inside the interval is answered by one render when it ends, and that render reads the state as it is then, so the newest state always reaches the pass. Ten signals for one pass in one block cost two renders, not ten.
- **An update that is put off is written down, beside the record.** Before the signal's caller is answered, the pass is marked as owed an update in the store's owed ledger (`PassStore.owe`), and the mark stays until an update that took the pass's turn after the mark was made has completed. A timer in the process that took the signal makes the update when the interval ends. If that process is gone by then (a function that was stopped, a restart, a deploy), nothing is lost: the pass's next signal makes the update, and so does `issuer.sendOwed()` on any instance (see Hosts below). The mark is not a member of the pass record, because two instances that each read a record, change it and write it back whole can undo one another, and a mark in the record could be taken off that way. Marks are added and removed one by one, and each is unlike every other, so no order of calls between instances loses one.
- **One instance has a pass's turn at a time.** An update takes the turn by adding a mark of its own and then reading the pass's marks: of two instances that find a pass due in the same moment, one renders and the other stands back and looks again a moment later. So an older render is never pushed after a newer one, by one instance or by several. Every update takes the turn before its fresh read, a signal's too, so a rotation that another instance makes while the turn is taken is found by that read and not undone by a live push. An instance that stops in the middle of an update leaves its mark behind: once the longest an update can take has passed (a read, a render and a push at their limit, 95 seconds by default), that update is owed like any other. Meanwhile the others look again soon, then after half as long again as the turn has been held, so a turn nobody holds any more costs them a few reads of the ledger. How long a mark holds its pass is said by the clock of the instance that wrote it; one more than a minute ahead of the reader's clock is held to the reader's.
- **An update that fails is tried again, and not for ever.** A render that throws or does not settle, a fresh read that cannot be taken, a push a provider did not take: the pass stays owed, and the update is tried again after one interval, then two, then four (an hour at most between tries), ten tries in all, by the process's timer or by the sweep. After the tenth it is given up and reported through `onError` (`operation: "update:gave-up"`), and the pass's next signal starts afresh. A try that a failed call on the store cut short (Redis out of reach for a moment) is reported (`operation: "update:owed"`) and has written nothing that says when to look again: the process that made it tries again by itself, after one interval, then two, then four, an hour at most between tries, for as long as it lives.
- **No push of unchanged content.** The issuer keeps a SHA-256 digest of what it last pushed to the pass (in the pass record, and never the content, which carries the capability links) and does not push the same again. The digest names only what every provider took: a push that was refused or did not settle takes it away, so the next update is pushed whatever it renders, and the first update of a card is always pushed. It is also forgotten when a manifest or a pass file hands out other content than was last pushed. And it is believed for `updateRate.pushUnchangedAfterSeconds`, an hour by default: once the last push is that old, the pass's next update is pushed whatever it renders. That is the bound on everything the comparison can get wrong.
- **For each pass, and never a count.** The stamp of the last render lives in the pass's own record, and what the pass is owed under its own key: per token under ERC-721, per id and account under ERC-1155, so two holders of one id do not wait on each other. Nothing is counted, so no number of signals uses anything up, and a new holder's card starts with none of the card before it.
- **Never held back:** the update that supersedes a pass (a transfer, a new owner's claim, the owner's rotation), retires it (a burn, a lost holding) or takes it dark, and the one that brings a dark pass back. The fresh read is taken for every signal whatever the rate says, so a burn or a transfer that only a `PassUpdate` reports is acted on at once. A live render that was on its way when the pass was superseded or went dark is not pushed after. A live push that was already sent is not called back: it can land after the voided or dark push, and nothing sends the voided or dark content again, so that card can be left showing the live content.

### What is compared

What `render` returned, and what each provider says decides its push beside the content (`pushInputs`). The Apple provider answers with its identifiers, its fallback images and its sharing setting; the Google provider with its class, language and view options and the message `messageFor` would set now. So a new template, or a reminder that depends on nothing but the time, is a change, and it is pushed with the pass's next signal. Give a provider of your own a `pushInputs(ctx)` that returns whatever its pushes depend on beside the content.

Things to know:

- **A provider has to say when a push did not land.** The issuer compares only where every provider that pushes sets `confirmsPush: true`, which says that its `notifyUpdate` rejects when the platform did not take the update. `@erc8426/apple` and `@erc8426/google` set it. Beside a provider that does not (one of your own written before this member existed, or a provider package older than this issuer), nothing is taken for pushed: every update the rate lets through is pushed, changed or not, and `onWarning` says so once. That is on purpose. A provider that resolves on a push that never reached the platform would otherwise leave the pass on older content until its content next changed. To have unchanged content left unpushed with a provider of your own, make its `notifyUpdate` reject when the platform did not take the update, and set `confirmsPush: true` on it. A wrapper that spreads a provider keeps its `confirmsPush`: one that catches the rejection (`{ ...apple, notifyUpdate: (ctx) => apple.notifyUpdate(ctx).catch(log) }`) must set `confirmsPush: false` beside it, or throw again.
- **What the two providers reject on.** `@erc8426/apple` rejects when APNs could not be reached, and when a device's notification did not land for a reason a later push can get past: no answer, a 429, a 5xx, and every refusal that is put right on your side (a provider token or a certificate APNs does not accept, a topic). It resolves on the answers Apple says not to send again, which speak of one device (`APNS_NOT_SENT_AGAIN`, the six reasons Apple lists, a device token that is gone among them). `@erc8426/google` rejects when the object did not land, or its message did not and a later try can still send it. A rejection is sent again as above, so a wrong key that is fixed within the tries heals by itself, and after them with the pass's next signal.
- **A render that shows the clock is never unchanged.** `updatedAt` moves with every signal, and "in 3 hours" moves by itself. A pass that prints either is pushed on every signal the rate lets through. Show a time and not a countdown, and leave `updatedAt` off the pass, unless every signal should reach the device.
- **Bytes behind a URL are not seen.** An image given as bytes is compared by its bytes (hashed, never written out). An image given as a URL is compared by its URL, so art that changes behind the same URL is taken for unchanged, for an hour at most (`pushUnchangedAfterSeconds`). Give each version of the art a URL of its own, or switch the comparison off: `updateRate: { pushUnchanged: true }` keeps the rate and pushes every render.
- **A provider that refuses every push keeps the others busy.** While one provider rejects (a Google class Google answers 400 for), nothing is taken for pushed, so the other provider is pushed on every update the rate lets through, and every update is tried its ten times. `onError` hears each refusal: put the provider right.
- **A Google message has an end.** The message `messageFor` returns is shown until `messageTtlSeconds` after it was set (a day by default). Unchanged content sets nothing again, so a reminder whose words do not change is set once and again when the digest is no longer believed (an hour later by default, given a signal), where 0.5.3 set it again with every signal.

What pushes without change cost one deployment is in [docs/deployment-notes.md](../../docs/deployment-notes.md), item 23.

### Hosts

- **A long-running process** makes the updates it puts off with its own timers, and tries again by itself where a call on the store failed. What its timers cannot make is an update another process left. So call `await issuer.sendOwed()` once when it starts, for what the process before it left owed (a deploy inside a pass's ten seconds). Where more than one instance shares the store, or one can stop without another starting in its place (a scale down, a crash), call it every few minutes too: the updates a stopped instance put off are made by the next sweep, and otherwise wait for the pass's next signal.
- **A host that stops a function with its response** (Vercel, Workers, any serverless host) cannot count on a timer. Call `issuer.sendOwed()` from a cron: it makes every owed update that is due, whichever function left it, one pass at a time with its fresh read first, from another pass each run, and resolves to `{ made, left }`. An update is then one cron period late at most. To have it out sooner, also keep the function until its own timers have run: `after(() => issuer.updatesSettled())` in Next.js 15, or `ctx.waitUntil(issuer.updatesSettled())` on Workers once the handler has answered. That waits for one try at each update the function put off: one interval at most, and a read, a render and a push at their limit. It needs the function's time limit to allow it, and is billed time where the host bills by duration. It does not wait for the tries after one that failed: those are the sweep's.
- **A script or a test** that should not exit with an update still to make awaits `issuer.updatesSettled()`: the timer by itself does not keep a Node process alive. One that plays days of chain time in seconds usually wants `updateRate: false`.

A read, a render or a push of an update that has not settled after `updateRate.timeoutSeconds` (30 by default, ten minutes at most) is given up and reported through `onError`, so that one call that never answers does not hold its pass, or the passes behind it. An update that is given up is tried again like any that failed, and a push that is given up is not taken for pushed; if it lands late all the same, the pass is pushed once more. Raise the limit where a render is slower than that (art made on demand): a render that is always given up never updates its pass. Updates that fall due together are made one at a time, as a batch's are.

Provider `pushInputs` shares the render's timeout budget. If the content is ready but those inputs fail or time out, it is pushed without comparison and no digest is remembered. Manifest and pass-file requests also stop waiting for those inputs at the configured timeout and serve their rendered content.

### What a signal costs, and more than one instance

The rate bounds renders and pushes. Each signal still costs its fresh read, which is what finds a burn or a transfer at once, and in the store one read of the pass record and a write of it when the second has moved. A signal that is put off costs one mark in the ledger beside that. One that is rendered costs three more reads and two writes of the record (the stamp, and the digest where it pushed) and three calls on the ledger (its own mark, the list, the removal). The update of a signal that was put off costs its fresh read, three reads and two writes of the record, and four calls on the ledger. Under ERC-1155 the update a transfer brings about reads the account's balance once more when it is rendered: the read of the transfer came before the pass's turn. A hundred signals for one pass within one second are two hundred chain reads, a hundred reads and one write of its record, a hundred marks, and no render. That is more than 0.5.3, where a signal cost one read and one write of the record whatever it did: the calls are what keeps two instances from undoing one another, and each is small.

With more than one instance it is still one rate, since the stamp lives in the pass record: a signal that reaches another instance inside the interval is put off there too, and of the instances that owe an update one makes it. There is no compare and set on a record, so a whole record written by another instance between a read and a write can put an older stamp or an older digest back. An older stamp costs a render inside the interval. An older digest costs a push of content the pass already shows, or, where the content has since gone back to exactly what that digest names, holds that one change until the digest is no longer believed. What a pass is owed is not in the record, and is not lost that way.

The rate asks three things of a pass store:

- **The owed ledger**: `owe`, `owedMarks`, `settleOwed` and `owed` (see `PassStore`). `memoryStores` has it, and `kvStores` has it on a key-value store with the set operations (`setAdd`, `setRemove`, `setMembers`: see the shims under Rate limiting). On a pass store without it the issuer keeps no rate at all, since it could not keep an update it put off: every signal is rendered and pushed, as 0.5.3 did, and `onWarning` says so once. For a store of your own in SQL the ledger is one table of `(pass_key, mark)` rows: `owe` inserts one, `settleOwed` deletes the marks it is given, `owedMarks` selects a pass's, and `owed` selects them all, by pass. Each must be one statement, never a list that is read and written back.
- **The record stored whole.** A store that keeps named columns only loses `renderedAt`, `pushedDigest` and `pushedAt`: the issuer then renders and pushes for every signal, and says so once through `onWarning`. It also loses `lost` (0.9.0, the block a retired pass was lost at, with the account found entitled there): nothing fails, and a seller behind the sale is served again as on 0.8.1.
- **Reads that see the last write.** On an eventually consistent store (Cloudflare Workers KV) a read can return a stamp or a digest from a minute ago, and a change back to content that was pushed before can then be taken for unchanged. Workers KV has no set operations either, so `kvStores` on it has no ledger and the issuer keeps no rate there, which is the safe outcome. Put the pass records in a Durable Object or in Redis to have one.

```ts
createIssuer({ ...config, updateRate: { intervalSeconds: 60 } });            // another interval
createIssuer({ ...config, updateRate: { pushUnchanged: true } });            // the rate, with every render pushed
createIssuer({ ...config, updateRate: { pushUnchangedAfterSeconds: 600 } }); // unchanged content is pushed again after ten minutes
createIssuer({ ...config, updateRate: { timeoutSeconds: 120 } });            // a render may take two minutes
createIssuer({ ...config, updateRate: false });                              // off, as 0.5.3 and earlier
```

The rate and the comparison are two switches because they fail differently: the rate can only make an update late, and the comparison can leave one out where the change is somewhere the issuer cannot see. `false` switches both off: every signal renders and pushes.

## Stores

The default in-memory stores are for one process only. With more than one instance, the nonce store must be shared or a nonce spent on one instance stays live on another. Since 0.3.0 `createIssuer` refuses the in-memory fallback in production (an `IssuerConfigError` naming the missing stores): pass `stores: kvStores(kv, { chainId, contract })`, or `stores: memoryStores()` to run one instance deliberately. Outside production a store left out falls back to memory with one warning (`onWarning`, default `console.warn`). Say which you are with `environment: "production"` or `"development"`: when set it decides, and `NODE_ENV` is only the fallback when it is left out. A real deployment ran for months with `NODE_ENV` unset, so a guard keyed on it alone protected nothing; when neither is set and `chainId` is a known mainnet (`MAINNET_CHAIN_IDS`: 1, 10, 137, 8453, 42161) the issuer warns once that production mode is undetermined and names the option.

Anyone can ask the challenge endpoint for a nonce. The in-memory store sweeps unconsumed nonces once their retention passes and caps itself at `maxNonces` (default 100000, dropping the oldest), and a KV store expires them by TTL. Neither is a defense against a flood on its own, since a flood past the cap evicts honest users' pending challenges; the built-in rate limiter (next section) is.

## Identical repeats

An identical repeat is not a replay. iOS in-app browsers send a GET, then a POST the phone aborts, then the same POST again, on every tap, and proxies retry a timed-out POST the same way. Following the spec revision, the issuer answers a repeat of an identical `POST /links/:link` (same link, same body bytes) or `POST /:tokenId/actions/:action` (same nonce, message, signature and body) that arrives while the first is in flight, or within `repeat.windowSeconds` (default 30) after it completed, with the first request's outcome: the action runs once and both callers get the same status and body (the repeat carries `X-Wallet-Pass-Repeat: true`). Only a presentation that differs is judged on its own: a different body on the same link is a new request, and a different request carrying a spent nonce is still `nonce_invalid`. Every judged outcome is recorded, refusals included, as the reference server does: a repeat of a refused presentation gets the same refusal and never `nonce_invalid`. Not recorded: a 5xx or any answer carrying `Retry-After` (a 503 `read_failed`, a 429), since those say the request could not be judged and a retry after `Retry-After` must meet a fresh read; and, on the signed route, a refusal that spent no nonce (`invalid_message`, `domain_mismatch`, `nonce_invalid`), so anonymous garbage never fills the store. The body's `Content-Type` is part of the key: the same bytes sent as a form and as JSON are two requests. The fresh read wins: on both routes the link is resolved and check (2), the fresh entitlement read, is taken before the repeat store is consulted, and the read's result is part of the key (with the link's binding and holder), so a repeat after a transfer is a new request and meets the fresh read (403 `not_owner`), a rotated link answers `unknown_capability`, and a recorded answer is never served once the world changed. `repeat.windowSeconds` bounds only byte-identical repeats in an unchanged world.

Deliberate taps stay distinct: the built-in confirm page puts a fresh random `attempt` field in its form on every render, so each tap posts a body of its own and executes, while the browser resending that same page's aborted POST (same body) is coalesced into the first. An integrator that POSTs a link directly and wants repeats to count sends a per-tap `attempt` (or any distinguishing body member, for example `{ "attempt": "<random>" }`); an identical immediate re-POST is treated as the same request by design. Outcomes live in `memoryRepeatStore()` (one process, bounded) by default; pass `repeat: { store: kvRepeatStore(kv) }` so instances share completed outcomes (in-flight sharing stays per process), or `repeat: false` to turn it off.

## Link secret

Capability links and pass download links are not stored. The pass record keeps a random seed per link, the link store is keyed by the SHA-256 digest of the token, and the token in the holder's URL is `HMAC-SHA256(linkSecret, seed)` (43 base64url characters). The issuer derives it again on every render and hashes the presented token before every lookup, so a read of the store yields no usable capability (Security Considerations). Set `linkSecret` to at least 32 bytes (`openssl rand -base64 32`), the same on every instance; rotating it retires every link at once, and the holders re-add their passes. Production refuses to start without it. In development a random one is used with a warning, and every link dies with the process.

## Rate limiting

On by default. The challenge, manifest and capability endpoints each count attempts per client address and path token (`challenge:<client>:<tokenId>`, `manifest:<client>:<tokenId>`, `capability:<client>:<link>`) and answer `429 { "error": "rate_limited" }` with a `Retry-After` header (whole seconds) past the limit. The attempt is counted before any work, so a refused request costs nothing but the count. Defaults: `challenge` 30 per 60 s, `manifest` 60 per 60 s, `capability` (GET and POST `/links/:link`, GET and HEAD `/passes/:link`) 60 per 60 s, `action` (POST `/:tokenId/actions/:action`) 30 per 60 s, `rotate` (POST `/:tokenId/rotate`) 10 per 60 s, plus `perClient` 120 per 60 s per family.

```ts
import { createIssuer, kvRateLimiter, kvKeyNamespace } from "@erc8426/issuer";

createIssuer({
  ...config,
  rateLimit: {
    challenge: { limit: 10, windowSeconds: 60 },
    manifest: false,                                   // one family off
    limiter: kvRateLimiter(kv, { prefix: `${kvKeyNamespace(scope)}rl:` }), // one limit across instances
    clientKey: (request) => request.headers.get("x-real-ip"),          // what counts as one client
  },
});
createIssuer({ ...config, rateLimit: false });        // off entirely
```

- `memoryRateLimiter()` (default) keeps an exact sliding window per key in process memory, at most `maxKeys` keys (100000, least recently seen dropped). With several instances each enforces its own share.
- `kvRateLimiter(kv)` keeps a fixed-window counter per key in the `KeyValueStore`, shared by every instance. With a store that implements the optional `incr` (Redis `INCR` plus `EXPIRE`) the count is exact; without it the counter is read and written back and racing attempts may undercount.
- Two buckets per family: the client with the path token (so one token hammered from one place is bounded), and `perClient`, the client alone with no token in the key (default 120 per 60 s per family), so a client cannot start a fresh bucket for every token id or link it names and mint nonces without bound. `perClient: false` leaves only the per-token buckets.
- `clientKey` defaults to `defaultClientKey`: the socket address the Node adapter records (`toNodeHandler` and `expressMiddleware` set it from `req.socket.remoteAddress`, dropping any client-sent value) and nothing a client can send. Every proxy header is client-supplied unless the proxy in front of you overwrites it, and a limiter keyed on a header the client picks is no limiter: a client that rotates the value starts a fresh bucket each time, and one that names a victim's address burns the victim's. This was confirmed live on a Vercel deployment with spoofed `CF-Connecting-IP` and `True-Client-IP`: Vercel overwrites `X-Real-IP` and `X-Forwarded-For` but passes those two through from the client untouched. Behind a proxy the socket address is the proxy's, so name the proxy: `rateLimit.trustProxy: "vercel"` (reads `x-real-ip`), `"cloudflare"` (`cf-connecting-ip`), `"fly"` (`fly-client-ip`), `"akamai"` (`true-client-ip`), `{ header }` for another, or `{ forwardedHops: n }` for the `X-Forwarded-For` hop your proxies appended (the hop that many from the right). Name the proxy that actually fronts the issuer, never a CDN that merely might. The same helpers are exported for a custom `clientKey` (`proxyClientKey`, `trustedHeaderClientKey`, `forwardedClientKey`); all fall back to the socket address.
- Any object with `hit(key, rule, nowMs)` is a `RateLimiter`.

Why the token is in every key: holders share addresses. A school's Wi-Fi, an office, a stadium, or a carrier's address translation puts many people behind one address, each presenting a different token (a class adding their student cards in the same minute, a venue's ticket holders at the door). A limit keyed by address alone refuses that crowd and does nothing against an attacker who spreads across addresses. Keyed by client and token together, thirty honest holders on one network are thirty keys, and the pattern the limit exists for, many requests for one token from one place, is still bounded. If you supply a `clientKey`, keep it per client; the issuer adds the token.

`kvStores(kv, { chainId, contract, prefix? })` builds all three stores on this interface. Every key is scoped by chain id and lowercased contract (`${prefix}${chainId}:${contract}:pass:${tokenId}`, and `:link:`, `:nonce:` alongside; `prefix` defaults to `erc8426:`), so two collections on one Redis never share a row even when they share token ids. Rows written by 0.2.x (`${prefix}pass:${tokenId}`) are migrated on first use: a miss under the scoped key reads the old row, copies the record under the new key without its links (they were raw tokens that cannot resolve under the digest scheme), deletes the old rows, and the issuer then supersedes the old serial with a new one, so the holder's installed pass gets the "Links reset, re-add" push and the next claim gets working links. Pass `legacy: false` once no 0.2.x row can remain.

```ts
interface KeyValueStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ttlSeconds?: number; onlyIfAbsent?: boolean }): Promise<boolean>;
  getDel(key: string): Promise<string | null>; // MUST be atomic
  del(key: string): Promise<void>;
  // Optional, and worth adding: write only where the key holds `expected`.
  compareAndSet?(key: string, expected: string, value: string): Promise<boolean>;
  // Optional, all three or none (Redis SADD, SREM, SMEMBERS). The rate per
  // pass keeps what a pass is owed in sets: without them there is no rate.
  setAdd?(key: string, member: string): Promise<void>;
  setRemove?(key: string, member: string): Promise<void>;
  setMembers?(key: string): Promise<string[]>;
}
```

**Give the store `compareAndSet`, as both shims below do.** The issuer reads a pass record, asks the chain, and writes the record back. With `compareAndSet` (from which `kvStores` makes `PassStore.replace`) a write that would land over another request's is refused, and the issuer looks again. Without it the later write wins, as it did through 0.7.0: in the moment a token or a contract account changes hands, a late write by one request can undo the claim another was just served. A pass store of your own gets the same from `replace`, and from `create` for the first record of a pass; the comments on `PassStore` give the SQL. A store that puts a `put` of its own in place of ours keeps working as before and does not get it: give it `replace` and `create` too.

Give the store the three set operations, as both shims below do. Without them `kvStores` has no owed ledger and the issuer keeps no rate per pass (it says so once through `onWarning`); under the ERC-1155 binding they are also what keeps the list of issued accounts right behind more than one instance.

### ioredis

```ts
import Redis from "ioredis";
import { kvStores, type KeyValueStore } from "@erc8426/issuer";

const redis = new Redis(process.env.REDIS_URL!);
const kv: KeyValueStore = {
  get: (k) => redis.get(k),
  async set(k, v, o = {}) {
    const args: (string | number)[] = [];
    if (o.ttlSeconds) args.push("EX", o.ttlSeconds);
    if (o.onlyIfAbsent) args.push("NX");
    return (await (redis.set as any)(k, v, ...args)) === "OK";
  },
  getDel: (k) => redis.getdel(k), // Redis 6.2+
  del: async (k) => void (await redis.del(k)),
  // A record is written only over the one it was made from.
  compareAndSet: async (k, expected, v) =>
    (await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('set', KEYS[1], ARGV[2]) return 1 end return 0", 1, k, expected, v)) === 1,
  setAdd: async (k, member) => void (await redis.sadd(k, member)),
  setRemove: async (k, member) => void (await redis.srem(k, member)),
  setMembers: (k) => redis.smembers(k),
};
createIssuer({ ...config, stores: kvStores(kv, { chainId: config.chainId, contract: config.contract }) });
```

### @upstash/redis (and Vercel KV)

```ts
import { Redis } from "@upstash/redis";

// automaticDeserialization off: kvStores writes JSON strings and parses them
// itself. (kvStores also accepts parsed values since 0.1.1, so either works.)
const redis = Redis.fromEnv({ automaticDeserialization: false });
const kv: KeyValueStore = {
  get: (k) => redis.get<string>(k),
  async set(k, v, o = {}) {
    const opts: Record<string, unknown> = {};
    if (o.ttlSeconds) opts.ex = o.ttlSeconds;
    if (o.onlyIfAbsent) opts.nx = true;
    return (await redis.set(k, v, opts)) === "OK";
  },
  getDel: (k) => redis.getdel<string>(k),
  del: async (k) => void (await redis.del(k)),
  compareAndSet: async (k, expected, v) =>
    (await redis.eval("if redis.call('get', KEYS[1]) == ARGV[1] then redis.call('set', KEYS[1], ARGV[2]) return 1 end return 0", [k], [expected, v])) === 1,
  setAdd: async (k, member) => void (await redis.sadd(k, member)),
  setRemove: async (k, member) => void (await redis.srem(k, member)),
  setMembers: (k) => redis.smembers(k),
};
```

Cloudflare Workers KV is eventually consistent and has no atomic read and delete, so it must not back the nonce store. Use a Durable Object or Upstash for nonces (`stores: { ...kvStores(workersKv, scope), nonces: kvStores(upstash, scope).nonces }` with `scope = { chainId, contract }`). Workers KV has no atomic compare and set either, so pass records there keep the race between two requests about one pass that 0.8.0 closes elsewhere: prefer Upstash or a Durable Object for them. Pass records on Workers KV work, with one cost: it has no set operations and its reads can be a minute old, so the issuer keeps no rate per pass there (every signal is rendered and pushed, as 0.5.3 did). Put the pass records where the nonces are to have the rate.

## API

- `createIssuer(options)` returns `{ config, stores, chain, handler, route, passUri, challengeUri, issueChallenge, authorize, rotate, onTransfer, onPassUpdate, sendOwed, updatesSettled, capabilityLinksFor }`.
- Providers: core's `PassDeliveryProvider`, either a `PassFormatProvider` (returns an acquisition URL) or a `PassFileProvider` (`passFile(ctx)` returns the file bytes and the issuer serves them at a rotating capability URL). `domain` must equal `baseUrl`'s host, because clients refuse to sign a challenge for any other domain.
- `ActionError(status, code, message?)`: throw from `execute` to refuse with a chosen status (never 403).
- `issuer.rotate(tokenId)` rotates programmatically with the same effect as the route (the caller authorizes). `authorize`, `publicClientChainReader`, `publicClientSignatureVerifier`, `eoaSignatureVerifier`, `memoryStores`, `kvStores`, `memoryKv`, `toNodeHandler`, `expressMiddleware` are exported for custom wiring.

## License

MIT
