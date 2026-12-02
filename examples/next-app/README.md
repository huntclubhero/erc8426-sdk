# ERC-8426 Pet Pass: a full example app

An open source, end to end app for [ERC-8426](https://eips.ethereum.org/EIPS/eip-8426), the Wallet Pass Extension for NFTs. Hatch a pet NFT, unlock its wallet pass with a signature, care for it through the links on the back of the pass, sell it, and watch the previous owner get refused. Use it to test the protocol, or fork it as the starting point for your own collection.

It runs with **no Apple or Google account**: the pass is drawn in the page from the exact content a wallet would receive. Add credentials and the same app serves real Apple Wallet and Google Wallet passes.

## Quickstart

Needs Node 22+, pnpm and [Foundry](https://getfoundry.sh) (for `anvil`).

```sh
pnpm install && pnpm build                                  # once, from the repository root
pnpm --filter @erc8426-examples/next-app chain              # terminal 1: anvil + PetPass + .env.local
pnpm --filter @erc8426-examples/next-app dev                # terminal 2: http://localhost:3000
```

Open http://localhost:3000, click **Use dev wallet** (or connect a browser wallet on chain 31337), **Hatch a pet**, then **Unlock my pass**.

`pnpm --filter @erc8426-examples/next-app smoke` runs the whole flow headlessly against the running app (mint, 401, challenge, signed manifest, replay, capability link, signed action, 403, transfer, rotation, the on-chain bound, and the conformance suite) and prints one line per check.

## What you can do in the app

| Page | What happens |
| - | - |
| Home | What ERC-8426 is, in three steps, and which delivery mode this instance runs. |
| Hatch | `/api/mint` mints a `PetPass` token to your address (the operator key owns the collection). |
| My passes | The pets you own now, from Transfer logs plus a fresh `ownerOf`. |
| Pass detail | Public on-chain state; **Unlock my pass** (gated manifest with a signed `acquire` proof); a live front and back preview of the pass; Add to Apple Wallet and Save to Google Wallet buttons when configured; care on the **signed path** (`client.signedAction`) and on the **capability path** (the links from the back of the pass); **Reset my pass links** (`client.rotatePassLinks`); a transfer form, after which your proof gets exactly 403 and your old links stop working; a live `PassUpdate` feed (`usePassUpdates`); and an activity log showing every status code. |

## The ERC-1155 edition (working draft)

The **Edition** page tries out a draft binding of ERC-8426 to ERC-1155. It is not part of the standard; it is here so the draft can be used before it is proposed. An ERC-1155 id has many holders and balances, so there is no "the owner":

- A pass belongs to an id **and an account**. Two holders of the same edition hold two passes, each with its own links.
- An account is entitled while a fresh `balanceOf(account, id)` is at least 1.
- Sending away one unit of three changes nothing. Sending the last one loses the pass: the fresh read refuses the old links at once (403), and the issuer retires them when it catches up (404).
- Holding again later is a first claim with new links, never the retired ones.
- A holder can reset its own links and nobody else's.
- The contract reuses the ERC-8426 interface id (`0xef5f1e71`): `passURI(uint256)` is the same function.

On the page: claim up to 3 units of edition 1 (free, open, testnet only), unlock your pass, vote, send units to another address and try the old links.

### One unit, one vote

The action on the edition pass is a vote, because it is the case that shows what a balance read cannot do. A fresh `balanceOf` proves an account holds a unit now. It cannot prove the unit has not voted: admit a vote on the fresh read, record it against the account, and one unit votes, moves to a second account, and votes again.

So the issuer's fresh read only admits the request, and the contract (`VoteEditionPass`) decides what the vote weighs: the account's balance at the proposal's snapshot, read from checkpoints it writes on every transfer. A unit that moves after the snapshot carries no vote, and the votes of all accounts never add up to more than the supply at the snapshot.

A vote can arrive three ways, and the contract is told which:

- **With the link on the pass** (the capability path), which is what a tap in Apple Wallet or Google Wallet does. Whoever holds the pass holds the link, so it is the weakest proof.
- **With a signature**, relayed by the issuer (the signed path).
- **In a transaction the holder sends**, the only proof the contract checks itself.

One rule covers all three: a vote replaces the account's earlier vote only if it arrived a stronger way. So a link can cast a vote once and never change one, a signed vote replaces a link vote, and the holder's own transaction replaces either and is final. That is the bound ERC-8426 asks of a capability action, enforced on chain, and it means the holder can overrule the issuer.

Every vote is for one named proposal. A link on the pass is made by the issuer for the proposal that is open (the action's `subject`) and ends when it closes, so a link seen once casts nothing on a later proposal; the page a phone shows before anything happens says which proposal the tap is for; and a signed vote sends it beside the proof. A vote never lands on "whichever proposal is newest".

"Open a new proposal" is a demo button (in a real deployment proposals come from governance). It exists because a visitor who claims after the last snapshot has no vote on that proposal, which is the lesson and also a dead end without it. One proposal is open at a time, for five minutes, so nobody can cut a vote short by opening another and holders hear of a new proposal at most that often.

It is a second issuer in the same app (`lib/edition.ts`), with `standard: "erc1155"`, under `/edition-pass`, against `VoteEditionPass` from `@erc8426/contracts`. It is off unless `EDITION_CONTRACT_ADDRESS` is set; `pnpm chain` deploys one locally. `node scripts/smoke-edition.mjs` runs the whole flow headlessly against the running app, including the attempt to vote twice with one unit.

## Architecture

```text
 Browser                                   Next.js server (this app)                    Chain
 ==============================            ========================================     ===================
 @erc8426/react                            app/wallet-pass/[...path]/route.ts           PetPass (ERC-721 +
   WalletPassProvider, AddToWalletButton,    @erc8426/issuer createIssuer, gated,        IERC721WalletPass +
   usePassUpdates                            capability links for feed/water/play        BoundedAction)
 @erc8426/client                               GET  /wallet-pass/:id          manifest    passURI(id) =
   getManifest, signedAction,       ======>    GET  /wallet-pass/:id/challenge            base + id
   rotatePassLinks, issuerDisplay              POST /wallet-pass/:id/actions/:action
 wallet: injected or dev burner                POST /wallet-pass/:id/rotate
                                               GET|POST /wallet-pass/links/:link
                                               GET  /wallet-pass/passes/:link  files      ownerOf (fresh read
                                             providers: preview (always), Apple, Google    on every request)
                                             app/api/mint, passes, pets, rpc, dev/fund
 /api/rpc (allowlisted proxy) ==========>    watchTransfers, watchPassUpdates  <======    Transfer, PassUpdate
                                             operator key: mints, relays capped cares ==> feed/water/play
```

```mermaid
sequenceDiagram
  participant U as Browser (client SDK)
  participant I as Issuer (this app)
  participant C as PetPass
  U->>C: supportsInterface(0xef5f1e71), passURI(id)
  U->>I: GET /wallet-pass/id
  I->>U: 401 proof_required + challenge URI
  U->>I: GET challenge?address=0x...
  I->>U: SIWE message (domain, token CAIP-19, acquire, nonce, expiry)
  Note over U: SDK checks the scope, then the wallet signs
  U->>I: GET /wallet-pass/id + Wallet-Pass-Proof/Signature
  I->>C: ownerOf(id) (fresh)
  I->>U: 200 manifest, Cache-Control no-store
```

Files worth reading first: `lib/server.ts` (the issuer, the care actions and the pass content), `components/PassDetail.tsx` (every client call), `scripts/chain.mjs` and `scripts/smoke.mjs`.

## How each spec requirement shows up

| ERC-8426 requirement | Where you see it |
| - | - |
| `supportsInterface(0xef5f1e71)` and `passURI` (Contract interface) | `PetPass` from `@erc8426/contracts`; the smoke test checks both; the client refuses contracts that fail ERC-165. |
| `passURI` for a nonexistent token reverts | The conformance step of the smoke test. |
| Manifest shape (Pass manifest) | Validated by `@erc8426/client` on every fetch. The extra `preview` format is allowed because clients MUST ignore format keys they do not recognize. |
| Gated configuration: 401 `proof_required` with a `challenge`, no URLs | "Unlock my pass"; `smoke` checks the body. |
| Challenge floor: domain, account, chain, CAIP-19 token, action, nonce, expiry | The issuer builds it; the client refuses to let your wallet sign one whose domain is not this site or whose token, action or account differ. |
| Single-use nonce | `smoke`: replaying a proof is 401 `nonce_invalid`. |
| 403 only for a verified proof from a non-entitled account | Try to unlock a pet you do not own, or after selling it. |
| Fresh `ownerOf` read on every action (check 2) | A sold pet's old links fail at once, before the watcher has even rotated them. |
| `Cache-Control: no-store`, and clients MUST NOT durably cache acquisition URLs | The manifest response; the app keeps the unlocked pass in memory only. |
| Rotation on transfer and on the new owner's first claim | `watchTransfers` in `lib/server.ts`; the new owner's manifest has fresh URLs. |
| Rotation on owner request (MUST in the capability configuration) | "Reset my pass links"; old links answer 404. |
| Capability configuration conditions | Feed, water and play are capability actions with a documented `bound`; they cannot transfer or approve; `BoundedAction` caps them on chain at 4 per pet per day (the 5th answers 429 `bound_reached`). |
| GET on a capability link has no side effect | Open a link in a browser: you get a confirm page; only its POST acts. |
| Issuer SHOULD present the contract; origin consistency (Phishing surface) | The issuer box on the detail page: contract address and "matches this site" via `originMatches`; the Add to Wallet buttons show the contract too. |
| `PassUpdate` / `BatchPassUpdate` | Every care, mint and transfer emits one; the live feed and the issuer's push both run off it. |
| Pass identifiers carry no personal data | Serials are random (shown under the preview). |

## Modes

**Local (default).** `pnpm chain` starts anvil on 8545, generates a fresh operator key at runtime, deploys `PetPass` with `passURI` base `http://localhost:3000/wallet-pass/`, appoints the operator, and writes `.env.local` (gitignored; it keeps any Apple or Google lines you added). If an RPC already answers on 8545 it redeploys there and exits. The dev wallet and its faucet exist only here: they need `DEV_WALLET=1` **and** chain id 31337.

**Testnet.** Deploy to any chain, then point the app at it:

```sh
RPC_URL=https://sepolia.base.org OPERATOR_PRIVATE_KEY=0x... NEXT_PUBLIC_BASE_URL=https://your-app.example \
  pnpm --filter @erc8426-examples/next-app deploy
```

It prints `CHAIN_ID`, `CONTRACT_ADDRESS` and `DEPLOY_BLOCK`. Put those, the same key, and `RPC_URL` in the environment. Users connect a browser wallet; the dev wallet is off. Set `MINT_API=off` if you do not want anyone to mint through the operator.

**Real wallet mode.** Add the Apple and/or Google variables from `.env.example`. Each provider is added only when all of its variables are present, and the Add to Wallet buttons appear for the configured platforms. Apple needs a Pass Type ID certificate and the WWDR G4 intermediate (see `packages/apple/README.md`); Google needs an issuer id and a service account (see `packages/google/README.md`). Apple only calls the PassKit web service (`/apple/v1/...`, mounted by `app/apple/[...path]/route.ts` outside the issuer's `/wallet-pass` tree) over public https, and Google only fetches images from public https, so live updates need a deployed origin.

## Deploying to Vercel

A live instance runs at **https://erc8426-demo.vercel.app** on Robinhood Chain testnet (chain 46630), built from this folder with the published `@erc8426/*` packages, with real Apple Wallet and Google Wallet delivery. Testnet only, unaudited example code.

Everything serverless hosting needs is built in and switches on from the environment:

- **Link secret.** Set `ISSUER_LINK_SECRET` to at least 32 bytes (`openssl rand -base64 32`), the same on every instance. Capability and pass download links are derived from it, so a store dump yields no link; production refuses to start without it, and rotating it retires every link at once (holders re-add their passes). Without it in development the issuer makes a random one per process.
- **Shared state.** Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or connect an Upstash store in the Vercel Marketplace, which sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`). `lib/kv.ts` then backs the issuer's nonces, pass records and links (`kvStores`), the Apple pass records and device registrations, and the Google object records with one Redis, so any instance can serve any request. Without it the stores are in memory, which is only correct for a single process.
- **Operator transactions.** With Redis, operator transactions take a cross-instance lock and a nonce recorded in Redis, so concurrent mints and cares on different instances never collide (a load-balanced RPC can report a stale pending nonce).
- **Rate limits.** With Redis configured the issuer counts through `kvRateLimiter` (one limit across every instance; `lib/kv.ts` implements `incr` with Upstash `INCR` plus `EXPIRE`); without it each instance counts on its own. On Vercel (`VERCEL` is set) clients are keyed by the address Vercel writes to `x-real-ip` (`rateLimit.trustProxy: "vercel"`); the CDN headers Vercel passes through from the client are not consulted.
- **Chain events.** On Vercel (`VERCEL` is set) the long-lived watchers are off. After a response, the app catches up on `Transfer` and `PassUpdate` logs since a stored cursor, at most once a minute across instances (`/api/sync` does the same on demand). Authorization never depends on it, since every request reads the owner fresh. The issuer updates a pass at most once per 10 seconds (its rate per pass) and puts a faster signal off to the end of the interval, marking the pass as owed an update in the store beside its record (the Upstash adapter in `lib/kv.ts` has the set operations that takes). On a serverless host no timer outlives the response, so the same hook then calls `issuer.sendOwed()`, which makes every owed update that has fallen due, whichever function left it, and `issuer.updatesSettled()`, which stays (ten seconds at most, and the update itself) for the ones this function put off. `/api/sync` sweeps every issuer the app runs. No cron is shipped: without one, an owed update on a quiet site waits for the next request to the app. For a floor of a minute, add a `crons` entry for `/api/sync` to a `vercel.json` (`{ "crons": [{ "path": "/api/sync", "schedule": "* * * * *" }] }`); how often a cron may run depends on your Vercel plan. With the watchers on (`CHAIN_WATCHERS`, the default anywhere but Vercel: a long-running host) the issuers' own timers make what they put off, and each issuer sweeps when it starts and every five minutes after, for what the process before it, or another instance that stopped, left owed. The passes show a lapse time and no "updated" stamp: a render that shows the clock is never unchanged, and the issuer does not push unchanged content.
- **Visitors without a wallet.** `BURNER_WALLET=1` offers "Use a demo wallet": a throwaway key in the browser. The operator pays for mints and cares. `DRIP_WEI` sends each burner a little testnet gas once, so it can try a transfer (capped per IP and per day).
- **Limits.** `/api/mint` is capped per IP and per day (`MINT_LIMIT_PER_IP`, default 5; `MINT_LIMIT_PER_DAY`, default 500). `MINT_API=off` closes it.

Setup:

1. Deploy the contract with `pnpm deploy` (see Testnet above) using `NEXT_PUBLIC_BASE_URL=https://<your-project>.vercel.app`.
2. Outside this monorepo, replace the `workspace:^` versions in `package.json` with the published version and set the framework to Next.js (`vercel.json`: `{ "framework": "nextjs" }`). Inside it, set the project root to `examples/next-app` and build the workspace packages first.
3. Set `RPC_URL`, `CHAIN_ID`, `CONTRACT_ADDRESS`, `DEPLOY_BLOCK`, `NEXT_PUBLIC_BASE_URL` and `OPERATOR_PRIVATE_KEY` (sensitive), plus the Apple and Google variables. Never set `DEV_WALLET`.
4. `NEXT_PUBLIC_BASE_URL` must be the production URL: the SIWE domain is its host, and clients refuse to sign for any other, so preview deployments on other hosts will not verify.
5. Check the deployment end to end: `BASE=https://<host> NEXT_PUBLIC_BASE_URL=https://<host> RPC_URL=... CHAIN_ID=... CONTRACT_ADDRESS=... pnpm smoke`.

Apple's `passkit-generator` is kept out of the bundle (`serverExternalPackages` in `next.config.mjs`).

## Security notes

- The operator key never leaves the server. The browser reads the chain through `/api/rpc`, an allowlisted proxy that forwards reads and already signed transactions only.
- The dev wallet key is stored in `localStorage` by design: it is a throwaway for a local chain. Never do this with a real key.
- `/api/mint` and `/api/drip` spend the operator's gas for anyone who asks. They are rate limited, and they are demo conveniences, not a pattern.
- The demo wallet (`BURNER_WALLET=1`) keeps its key in `localStorage`. It is for a test network only.
- This is teaching code built on tested packages, not an audited product.

## License

MIT
