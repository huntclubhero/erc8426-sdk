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

Everything serverless hosting needs is built in and switches on from the environment. (For a host whose process stays up, a container for instance, see [Run it on a long-running host](#run-it-on-a-long-running-host) below.)

- **Link secret.** Set `ISSUER_LINK_SECRET` to at least 32 bytes (`openssl rand -base64 32`), the same on every instance. Capability and pass download links are derived from it, so a store dump yields no link; production refuses to start without it, and rotating it retires every link at once (holders re-add their passes). Without it in development the issuer makes a random one per process.
- **Shared state.** Set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` (or connect an Upstash store in the Vercel Marketplace, which sets `KV_REST_API_URL` and `KV_REST_API_TOKEN`). `lib/kv.ts` then backs the issuer's nonces, pass records and links (`kvStores`), the Apple pass records and device registrations, and the Google object records with one Redis, so any instance can serve any request. It is reached over REST (`lib/storeUpstash.ts`): one HTTPS request per command and no connection to keep, which is what a function that stops with its response needs. Without it the stores are in memory, which is only correct for a single process.
- **Operator transactions.** With Redis, operator transactions take a cross-instance lock and a nonce recorded in Redis, so concurrent mints and cares on different instances never collide (a load-balanced RPC can report a stale pending nonce).
- **Rate limits.** With Redis configured the issuer counts through `kvRateLimiter` (one limit across every instance; `lib/kv.ts` implements `incr` with `INCR` plus `EXPIRE`); without it each instance counts on its own. On Vercel (`VERCEL` is set) clients are keyed by the address Vercel writes to `x-real-ip` (`lib/caller.ts` gives the issuers their `rateLimit.clientKey`); the CDN headers Vercel passes through from the client are not consulted.
- **Chain events.** On Vercel (`VERCEL` is set) the long-lived watchers are off. After a response, the app catches up on `Transfer` and `PassUpdate` logs since a stored cursor, at most once a minute across instances (`/api/sync` does the same on demand). Authorization never depends on it, since every request reads the owner fresh. The issuer updates a pass at most once per 10 seconds (its rate per pass) and puts a faster signal off to the end of the interval, marking the pass as owed an update in the store beside its record (the store adapter in `lib/kv.ts` has the set operations that takes). On a serverless host no timer outlives the response, so the same hook then calls `issuer.sendOwed()`, which makes every owed update that has fallen due, whichever function left it, and `issuer.updatesSettled()`, which stays (ten seconds at most, and the update itself) for the ones this function put off. `/api/sync` sweeps every issuer the app runs. No cron is shipped: without one, an owed update on a quiet site waits for the next request to the app. For a floor of a minute, add a `crons` entry for `/api/sync` to a `vercel.json` (`{ "crons": [{ "path": "/api/sync", "schedule": "* * * * *" }] }`); how often a cron may run depends on your Vercel plan. With the watchers on (`CHAIN_WATCHERS`, the default anywhere but Vercel: a long-running host) the issuers' own timers make what they put off, and a timer inside the process sweeps every issuer seconds after it starts and about once a minute after, for what the process before it, or another instance that stopped, left owed (see the next section; with that timer off, each issuer sweeps when it starts and every five minutes after). The passes show a lapse time and no "updated" stamp: a render that shows the clock is never unchanged, and the issuer does not push unchanged content.
- **Visitors without a wallet.** `BURNER_WALLET=1` offers "Use a demo wallet": a throwaway key in the browser. The operator pays for mints and cares. `DRIP_WEI` sends each burner a little testnet gas once, so it can try a transfer (capped per IP and per day).
- **Limits.** `/api/mint` is capped per IP and per day (`MINT_LIMIT_PER_IP`, default 5; `MINT_LIMIT_PER_DAY`, default 500). `MINT_API=off` closes it.

Setup:

1. Deploy the contract with `pnpm deploy` (see Testnet above) using `NEXT_PUBLIC_BASE_URL=https://<your-project>.vercel.app`.
2. Outside this monorepo, replace the `workspace:^` versions in `package.json` with the published version and set the framework to Next.js (`vercel.json`: `{ "framework": "nextjs" }`). Inside it, set the project root to `examples/next-app` and build the workspace packages first.
3. Set `RPC_URL`, `CHAIN_ID`, `CONTRACT_ADDRESS`, `DEPLOY_BLOCK`, `NEXT_PUBLIC_BASE_URL` and `OPERATOR_PRIVATE_KEY` (sensitive), plus the Apple and Google variables. Never set `DEV_WALLET`.
4. `NEXT_PUBLIC_BASE_URL` must be the production URL: the SIWE domain is its host, and clients refuse to sign for any other, so preview deployments on other hosts will not verify.
5. Check the deployment end to end: `BASE=https://<host> NEXT_PUBLIC_BASE_URL=https://<host> RPC_URL=... CHAIN_ID=... CONTRACT_ADDRESS=... pnpm smoke`.

Apple's `passkit-generator` is kept out of the bundle (`serverExternalPackages` in `next.config.mjs`).

## Run it on a long-running host

The other way to host it: one process that stays up (a container, a VM, `next start` under a supervisor) with a Redis or Valkey beside it. Nothing outside has to call it: no cron, no function per request. The serverless instructions above stay as they are; these are the parts that differ.

A host is taken for long-running unless `VERCEL` is set or `CHAIN_WATCHERS=off` says otherwise. That is the same test the app has always used for its chain watchers.

### The store

Set `REDIS_URL` to any Redis (6.2 or later) or Valkey: `redis://host:6379`, or `rediss://` for TLS, with the user, the password and the database number in the URL where there are any. `lib/storeRedis.ts` speaks the Redis protocol to it with [node-redis](https://github.com/redis/node-redis) (`@redis/client`), and everything the app keeps is the same code on either store: `lib/kv.ts` is written against the few commands in `lib/store.ts`, and one list of tests, `test/storeContract.ts`, holds both clients to it (the Redis protocol client on a real server, the Upstash client on an in-memory stand in).

- **One connection for the process**, opened by the first command and never by a build. A lost connection is opened again with a longer wait each time (50 ms doubling to 5 s), for as long as the process lives.
- **Nothing hangs when the store is down.** A command waits `REDIS_TIMEOUT_MS` (default 5000) at most for a missing connection and as long again for its answer, then fails with a `StoreUnavailableError`; once the connection has been missing that long, commands fail at once until it is back. The log has one line when the store goes and one when it returns.
- **Which store wins.** If the Upstash REST names are set they win, and `REDIS_URL` is not used: a deployment that worked before this choice existed keeps the store it had. The app says so once in the log, and `/healthz` names the store in use. **To use `REDIS_URL`, remove `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL` and `KV_REST_API_TOKEN` from the environment.** If you are moving a project off Vercel, note that the Upstash integration there may have set a `REDIS_URL` of its own: do not carry that value over, set `REDIS_URL` to the new store.
- **It has to last.** The store holds the pass records, the device registrations and the links. Give it a volume and persistence, or use a managed one: a store that comes back empty has forgotten every pass that is installed on a phone. Moving to a new store is the same loss unless the keys are copied (they all start with `erc8426-demo:`).
- A private certificate authority in front of a `rediss://` store is given to Node the usual way, with `NODE_EXTRA_CA_CERTS`.
- The tests of the Redis protocol client need a server to talk to: `REDIS_TEST_URL=redis://127.0.0.1:6379 pnpm test` (from the repository root). They write under a key prefix of their own, delete what they wrote and never flush. Without `REDIS_TEST_URL` they are skipped, and say so.

### The timer

On a long-running host the catch-up that `/api/sync` does for a host with a cron runs on a timer inside the process (`lib/longRunning.ts`, started once by `instrumentation.ts` when the server starts, never during a build). A turn starts every issuer the app is configured for, so the watchers run from the first seconds of the process and not from the first request that happens to reach each one, then:

- applies the pet's `Transfer` and `PassUpdate` logs since the stored cursor, which is also what a process that was down for a while missed;
- runs the edition's catch-up (the read over the accounts it issued to, then its logs) and the member pass's read;
- makes the owed updates that are due for every issuer (`sendOwed`), whichever process left them. The first turn, two seconds after the server is up, is the sweep a process owes at its start.

Each step is the function the pages and `/api/sync` call, with the lease it takes there: with a shared store, once a minute at most across every instance, however many of them run a timer. Turns never overlap (the next is timed from the end of the last), a step that fails is logged and the others still run, and a failure never ends the process.

`SYNC_TIMER` sets the seconds between turns (at least 5) or turns the timer `off`. The default is 65: the catch-up is leased for a minute, and a turn that came exactly a minute after the last could find its own lease not yet run out (the store counts the minute on its own clock) and do nothing until the turn after. `/api/sync` still works, for hosts that would rather drive it from a cron.

The watchers poll the chain once a second each: about four requests a second with every demo configured, all day (measured on a local chain with the app idle). Where the RPC limits you, `CHAIN_WATCHERS=off` with `SYNC_TIMER=65` keeps the timer and drops the watchers, which leaves about ten requests a turn: links then rotate and passes update within about a minute of a change made outside the app, where the watchers take a second or two. Authorization never waits for either: every request reads the chain fresh.

**Stopping.** On `SIGTERM` (how a container host asks a process to go) the timer starts no new turn and the watchers stop; Next.js stops taking requests, lets the ones in flight end, and exits. A turn that is cut short loses nothing: the cursor moves only after its logs were applied, and what the issuers owed is marked in the store for the next process, whose first turn makes it.

### Health

- `GET /healthz`: 200 `{ "ok": true, "store": "redis" }` when the app is configured and its store answers a `PING`, 503 with an `error` code when not. Configured includes `ISSUER_LINK_SECRET`: the issuers refuse to start in production without one of 32 bytes or more, and an instance whose every page would answer 500 is not ready. No chain call. **Point the load balancer here.** An answer is reused for two seconds, so the check costs the store one command every two seconds at most.
- `GET /livez`: 200 whenever the process can answer. It does not look at the store. **Point the container's own health check here**: a store that is down is not cured by restarting the app, and `/healthz` already takes the instance out of rotation.

### Who is calling (rate limits)

A Next.js route cannot see the socket a request came in on, so the app knows a caller's address only from a header a proxy wrote. Off Vercel it believes none until told: **with nothing set, every caller is counted as one**, which is safe and coarse (one busy visitor spends the rate limits and the daily mint cap of all). With real visitors, put a proxy in front and name it:

| `TRUST_PROXY` | The caller's address is read from |
| - | - |
| `vercel`, `cloudflare`, `fly`, `akamai` | the header that proxy writes over on every request (`x-real-ip`, `cf-connecting-ip`, `fly-client-ip`, `true-client-ip`) |
| `header:<name>` | a header your own proxy writes over |
| a number, such as `1` | that many hops from the right of `X-Forwarded-For`, for proxies that append to it (`1` for one load balancer in front) |

A header is only as good as the door: whoever can reach the app without going through the proxy can write the header themselves, and with it pick a fresh rate limit bucket for every request. Either make the proxy the only way in, or set `ORIGIN_SECRET`: the proxy's header is then believed only on a request that carries the same value in `x-origin-secret`, and everything else is counted together as one caller. To check the setting, mint once through the proxy and look in the store for a key ending in `limit:mint:ip:<your address>`; `unknown` or `direct` in its place means the app does not believe the proxy.

### The container

`Dockerfile` (in this folder) builds the app as a self-contained server and runs it as one process. Build it from the repository root, because the app depends on the workspace packages beside it:

```sh
docker build -f examples/next-app/Dockerfile -t erc8426-example .
docker run --env-file app.env -p 3000:3000 erc8426-example
```

- It builds with `NEXT_OUTPUT=standalone`, which `next.config.mjs` turns into `output: "standalone"`. Every other build is unchanged.
- Nothing is baked in. Every setting is read from the environment when a request needs it (no `NEXT_PUBLIC_` value is compiled into the pages either), so one image runs against any chain and any address. `.dockerignore` at the repository root keeps every `.env` file out of the build, and the Dockerfile deletes any that got in.
- It runs as the `node` user, not root, listens on `PORT` (default 3000) on every interface, and has a health check on `/livez`.
- **The image itself has not been built yet**: the machine this was written on had no container runtime. What was run is everything short of it: every `RUN` line of the build stage, as written and in order, on Linux with Node 22, and the server that came out of it started from a copy laid out as the run stage lays it out, as a user that is not root, on a port from `PORT`, against a real Redis, with the four smoke scripts passing against it and a `SIGTERM` ending it with exit code 0. The base image, the `COPY` lines, the `HEALTHCHECK` and the ignore file are what a first `docker build` still has to prove.

**From the published packages**, outside this monorepo: copy this folder without its `test` folder (the tests run from the repository root, with its dev dependencies, and the build would stop at them), replace each `workspace:^` in `package.json` with the published version, then

```sh
npm install
NEXT_OUTPUT=standalone npx next build
cp -r .next/static .next/standalone/.next/static
PORT=3000 HOSTNAME=0.0.0.0 node .next/standalone/server.js
```

The server is at `.next/standalone/server.js` there (inside the monorepo it is `.next/standalone/examples/next-app/server.js`, because files are traced from the repository root). In a Dockerfile those are the same two stages with these commands.

### The settings

Set on the host:

| Setting | Value |
| - | - |
| `RPC_URL`, `CHAIN_ID`, `CONTRACT_ADDRESS`, `DEPLOY_BLOCK`, `OPERATOR_PRIVATE_KEY` | as for any deployment (the key is a secret) |
| `NEXT_PUBLIC_BASE_URL` | the address people open, which is the proxy's if there is one (see below) |
| `ISSUER_LINK_SECRET` | a secret of 32 bytes or more, the same on every instance; keep the one you had, since a new one retires every link at once and holders re-add their passes |
| `REDIS_URL` | the store (a secret if it holds a password) |
| `TRUST_PROXY`, `ORIGIN_SECRET` | the proxy in front, if there is one |
| `PORT` | if not 3000 |
| the Apple, Google, edition, member and rental settings | unchanged, where you use them |

Optional: `SYNC_TIMER`, `CHAIN_WATCHERS`, `REDIS_TIMEOUT_MS`.

Do not carry over from a serverless deployment: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `KV_REST_API_URL`, `KV_REST_API_TOKEN` (they would win over `REDIS_URL`), an old `REDIS_URL`, `KV_URL` and `KV_REST_API_READ_ONLY_TOKEN` (never read), and `VERCEL` or `CHAIN_WATCHERS=off` (either marks the host as one that does not stay up).

### Keeping the address: a proxy in front

Passes that are already on phones call back to the address they were made with, and every challenge is signed for its host. If the app moves, the address must not. `deploy/vercel-proxy/vercel.json` turns a Vercel project into nothing but a proxy that sends every path to the new host (put your origin in place of `https://origin.example.com`, make that folder the project's root directory, and set `ORIGIN_SECRET` in the project to the value the app has):

```json
{
  "routes": [
    {
      "src": "/(.*)",
      "dest": "https://origin.example.com/$1",
      "transforms": [{ "type": "request.headers", "op": "set", "target": { "key": "x-origin-secret" }, "args": "$ORIGIN_SECRET", "env": ["ORIGIN_SECRET"] }]
    }
  ]
}
```

That is the shape Vercel documents for [putting it in front of an external origin](https://vercel.com/docs/rewrites) with a secret header. Without the secret, the plain form is `{ "rewrites": [{ "source": "/:path*", "destination": "https://origin.example.com/:path*" }] }`. Any other reverse proxy does the same job.

What has to stay true:

- **`NEXT_PUBLIC_BASE_URL` on the app is the public address, the proxy's, not the host's own.** The pass's web service URL, the links on the cards, the Google save origin and the domain of every challenge are made from it, and none of them reads the `Host` header. The contract's `passURI` already points there.
- **The proxy passes every path and method through untouched**: `/wallet-pass`, `/apple` and the other issuers' trees, `/api`, and the pages. Apple's devices send `POST` and `DELETE` with an `Authorization` header to `/apple/v1/...`.
- **The app is told who is calling**: `TRUST_PROXY=vercel` (Vercel sends the visitor's address to the origin in `x-real-ip`) with `ORIGIN_SECRET`, or every visitor shares one rate limit.
- **Nothing needs caching.** Every page and API answer is rendered per request and says `no-store`; only the hashed files under `/_next/static` may be kept.
- The Vercel project then needs none of the app's settings, and it must not also build the app.

This file was written from Vercel's documentation and was not deployed while this was written. After pointing a proxy at the host, check it end to end with the smoke script against the public address: `BASE=https://<public host> NEXT_PUBLIC_BASE_URL=https://<public host> RPC_URL=... CHAIN_ID=... CONTRACT_ADDRESS=... pnpm smoke`. It sends query strings, signed headers and `POST` bodies through the proxy and fails loudly if any of them is lost on the way.

## Security notes

- The operator key never leaves the server. The browser reads the chain through `/api/rpc`, an allowlisted proxy that forwards reads and already signed transactions only.
- The dev wallet key is stored in `localStorage` by design: it is a throwaway for a local chain. Never do this with a real key.
- `/api/mint` and `/api/drip` spend the operator's gas for anyone who asks. They are rate limited, and they are demo conveniences, not a pattern.
- The demo wallet (`BURNER_WALLET=1`) keeps its key in `localStorage`. It is for a test network only.
- This is teaching code built on tested packages, not an audited product.

## License

MIT
