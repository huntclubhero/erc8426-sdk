# Deploy

The issuer and the Apple web service are Fetch API handlers (`Request` in, `Response` out), so the same code mounts anywhere. What changes between hosts is state (stores), long-lived connections (chain watchers, APNs) and which Node APIs exist. Store and framework details for the issuer are in its [README](../packages/issuer/README.md).

## What needs to persist

| State | Package | Requirement |
| - | - | - |
| Nonces | issuer | Shared across instances with an **atomic read and delete** (`getDel`). Otherwise a nonce spent on one instance stays live on another. |
| Pass records and link bindings | issuer | Shared, durable. `kvStores(kv, { chainId, contract })` covers nonces, records and links, keyed per collection. The record also carries the rate per pass and the mark of an update that was put off, so store it whole. With more than one instance give the key-value store `compareAndSet` (a pass store of your own: `replace` and `create`), so that a record is written only over the one it was read from. |
| Apple pass records and device registrations | apple | Durable `ApplePassStore`. Records hold `PassContent`; serialize `Date` and `Uint8Array` values. |
| Google object records | google | Durable `GoogleObjectStore` (get, put, delete), so object ids survive restarts. |

The in-memory defaults are for tests and a single process only. `createIssuer` refuses them under `NODE_ENV=production` unless every store is named (`stores: kvStores(kv, { chainId, contract })`, or an explicit `stores: memoryStores()` for a deliberate single instance), and warns once outside production.

## Apple signing cost under a burst

Every pass file the Apple provider serves is built and signed at that moment: the images are fetched when they are given as URLs, the bundle's manifest is hashed, and the Pass Type ID key signs it. Nothing is cached between requests. That holds for a download and for every 200 answer of the web service's latest-pass route.

What bounds it is the conditional fetch. The web service sends `Last-Modified` and an `ETag`, and answers a request that shows it already has the pass with 304, without building anything: an `If-None-Match` that carries the tag, or, when that header is absent, an `If-Modified-Since` that is not older. Apple's Wallet Developer Guide (archived) asks for the second ("Support the If-Modified-Since caching mechanism on this endpoint"), and the current endpoint reference lists only the `Authorization` header. Apple's documentation does not mention `If-None-Match`, and this SDK has no evidence that Wallet sends it; it is evaluated because ERC-8426 asks an issuer to evaluate both (RFC 9110, Section 13), and when both are sent `If-None-Match` decides. The tag is derived from the record's `updatedAt`, the value behind `Last-Modified`, and from the token presented, so a superseded pass has a tag of its own and a device still holding the live pass under a retired token is never told 304. One departure from RFC 9110, on purpose: `If-None-Match: *` is not honoured, because it would tell exactly that device to keep its live pass.

So the cost to plan for is one signature per registered device per real change, arriving as the devices answer the push. An update pushed to every pass of a collection at once asks the host for that many signatures at once.

- Push a collection-wide change in batches, at a rate the host signs comfortably. Measure one `buildPkpass` on the production host first; the time depends on the key, the images and the CPU.
- Give images as bytes, or serve their URLs from somewhere fast and close: a slow image origin is paid on every build.
- A superseded pass is rebuilt on every fetch unless the device sends the superseded pass's own tag in `If-None-Match` (a retired token is never answered 304 on `If-Modified-Since` alone). Plan for one build per old device per push, and pushes to superseded registrations stop after `SUPERSEDED_PUSH_WINDOW_MS`.
- Do not push when nothing changed. The provider's `notifyUpdate` always pushes, so call it for real changes only. `@erc8426/issuer` does that for you: it calls `notifyUpdate` at most once per pass per interval, and not at all for content it has already pushed to the pass (Rate per pass in its [README](../packages/issuer/README.md)). ERC-8426 asks an issuer not to push unchanged content, because a platform can throttle updates for an issuer that does. `notifyUpdate` rejects when APNs could not be reached, or when a device's notification did not land for a reason a later push can get past (no answer, a 429, a 5xx, a provider token or topic APNs refuses), so the issuer does not count a push that did not land, and sends it again.

## Next.js on Vercel

```ts
// app/wallet-pass/[...path]/route.ts
import { after } from "next/server";
import { issuer } from "@/lib/issuer";
export const runtime = "nodejs"; // Apple signing and APNs need Node APIs
function handle(request: Request) {
  after(() => issuer.updatesSettled()); // see "Owed updates" below
  return issuer.handler(request);
}
export { handle as GET, handle as POST, handle as HEAD, handle as OPTIONS };
```

```ts
// app/apple/[...path]/route.ts  (the PassKit web service, basePath "/apple")
import { apple } from "@/lib/issuer";
export const runtime = "nodejs";
export const GET = apple.webService;
export const POST = apple.webService;
export const DELETE = apple.webService;
```

- **Stores:** Upstash Redis (or Vercel KV, which is Upstash) through `kvStores`; the issuer README has the adapter. Give it the three set operations (`setAdd`, `setRemove`, `setMembers`): the rate per pass keeps what a pass is owed in sets, and without them the issuer keeps no rate. Use Postgres or Redis for the Apple and Google stores.
- **Events:** serverless functions cannot hold a `watchTransfers` subscription. Use an indexer webhook (below), or a Vercel Cron job that reads `Transfer`, `PassUpdate` and `BatchPassUpdate` logs since the last processed block and calls the same hooks.
- **Owed updates:** the issuer updates a pass at most once per interval (its rate per pass, 10 seconds by default) and puts a faster signal off to the end of the interval. The pass is marked as owed that update in the store, so it is never lost, but the timer that would make it does not outlive a function that is stopped with its response. Two lines cover it:
  - A Vercel Cron job (once a minute) that calls `await issuer.sendOwed()`: it makes every owed update that is due, whichever function left it (one that put a signal off, or one that was stopped in the middle of an update). This one is the floor: with it alone an update is at most one cron period late. It is also what tries again an update that failed.
  - `after(() => issuer.updatesSettled())` in every route that reaches the issuer (the catch-all above, a webhook, the cron itself), so that the update goes out when its interval ends and not at the next cron run. `after` is from `next/server` and needs Next.js 15; it runs once the response is sent. It waits for one try at each update the function put off: one interval at most, plus a read, a render and a push (each given up at `updateRate.timeoutSeconds`, 30 by default), so the function's time limit has to allow about that, and it is billed time on a plan that bills by duration. Leave it out and the cron still makes every update.
- **Secrets:** Vercel environment variables, marked sensitive. Base64 PEM files to keep their newlines intact. `linkSecret` (the example reads `ISSUER_LINK_SECRET`) is one of them: 32+ bytes, the same on every instance, required in production; the links are derived from it, so a store dump yields none.
- **APNs:** the client reuses its HTTP/2 session within a warm instance; a cold start reconnects once. That is fine at pass-update volumes. Each push is sent once by default, and a serverless function has no queue of its own: a lost supersede push leaves the old pass stale until the device next fetches. Record failed outcomes from `onPush` and push the serial again from a cron job or a queue (see "A lost push" in the [Apple notes](platforms/apple.md)).
- **Preview deployments:** Apple only calls `https` web services on public hosts, so test device updates on a deployed preview, not localhost.

## Node and Express

```ts
import express from "express";
import { expressMiddleware, toNodeHandler, watchPassUpdates, watchTransfers } from "@erc8426/issuer";
import { apple, issuer, publicClient } from "./issuer";

const app = express();
app.use(expressMiddleware(issuer)); // /wallet-pass/*, next() for anything else
app.all("/apple/*", async (req, res) => {
  const response = await apple.webService(toRequest(req)); // any Express to Fetch adapter
  res.status(response.status);
  response.headers.forEach((v, k) => res.setHeader(k, v));
  res.end(Buffer.from(await response.arrayBuffer()));
});
app.listen(3000);

watchTransfers({ client: publicClient, issuer });
watchPassUpdates({ client: publicClient, issuer });
await issuer.sendOwed(); // updates the process before this one put off and did not make
// More than one instance on the store, or one that can stop without another starting: sweep every few minutes too.
setInterval(() => void issuer.sendOwed().catch((e) => console.warn(e)), 5 * 60_000).unref();
```

With the APNs client's `retry` off, which is the default, a lost supersede push leaves an installed pass stale until the device next fetches; a queue-backed caller should push a supersede again when `onPush` reports a `retryable` outcome.

A long-running process is the best home for this SDK: watchers hold their subscriptions, APNs keeps one session open, in-memory caches (Google access tokens, parsed keys) stay warm, and the timers of the rate per pass make the updates it puts off, trying again by themselves where a call on the store failed (after one interval and then longer, an hour at most between tries). What they cannot make is an update another process left. Call `await issuer.sendOwed()` once at start, for what the process before this one left owed, and every few minutes as well where more than one instance shares the store or one can stop without another starting in its place: the updates a stopped instance put off are made by the next sweep, and otherwise wait for the pass's next signal. Run more than one instance only with shared stores. `http.createServer(toNodeHandler(issuer))` works without Express.

## Cloudflare Workers and Hono

```ts
import { Hono } from "hono";
const app = new Hono();
app.all("/wallet-pass/*", async (c) => {
  const response = await issuer.handler(c.req.raw);
  c.executionCtx.waitUntil(issuer.updatesSettled()); // see "Owed updates" below
  return response;
});
export default {
  fetch: app.fetch,
  // A Cron Trigger: the updates a stopped Worker left owed.
  scheduled: (_event: unknown, _env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }) => ctx.waitUntil(issuer.sendOwed()),
};
```

- **Nonces must not live in Workers KV.** KV is eventually consistent and has no atomic read and delete. Put nonces in a Durable Object or Upstash: `stores: { ...kvStores(workersKv, scope), nonces: kvStores(upstash, scope).nonces }` with `scope = { chainId, contract }`. Links can live in KV. Workers KV has no atomic compare and set either, so pass records there keep the race between two requests about one pass that 0.8.0 closes elsewhere: prefer Upstash or a Durable Object for them. Pass records can too, at a cost you should choose knowingly: KV has no set operations and its reads can be a minute old, so the issuer keeps no rate per pass on it. Every signal is then rendered and pushed, as 0.5.3 did, and the issuer says so once at start. Put the pass records in the Durable Object or in Upstash as well (`passes: kvStores(upstash, scope).passes`) to have the rate.
- **Apple needs Node.** `@erc8426/apple` uses `node:http2` for APNs, and pass signing uses `node-forge` over Node buffers. Workers do not provide `node:http2`. Run the Apple provider and web service on a Node host, or run the whole issuer there if you serve Apple passes.
- **Google on Workers** uses `jose` (Web Crypto) and `node:crypto` helpers; it should run under the `nodejs_compat` flag but has not been verified there.
- **Events:** a Cron Trigger that reads logs since the last block, or an indexer webhook into a Worker route.
- **Owed updates:** as on Vercel, a Worker is stopped with its response, and an update the issuer put off is marked as owed in the store (where the pass store has the owed ledger: see the line on Workers KV above). A Cron Trigger that calls `issuer.sendOwed()` makes every one that is due. `waitUntil(issuer.updatesSettled())`, called once the issuer has answered, keeps the Worker for the ones it put off itself, within the time the platform gives `waitUntil`.

## Indexer webhooks

Any indexer that delivers contract logs (Alchemy, QuickNode, Goldsky) can drive rotation and updates. Verify the provider's signature, decode the logs, and call the hooks in log order:

```ts
import { decodeEventLog } from "viem";
import { erc721Abi, walletPassAbi } from "@erc8426/core";

export async function POST(req: Request) {
  const raw = await req.text();
  if (!verifyProviderSignature(req.headers, raw)) return new Response(null, { status: 401 });
  for (const log of logsFrom(JSON.parse(raw))) {           // provider-specific shape
    if (log.address.toLowerCase() !== COLLECTION.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: [...erc721Abi, ...walletPassAbi], data: log.data, topics: log.topics });
      if (ev.eventName === "Transfer") await issuer.onTransfer(ev.args.tokenId, ev.args.from, ev.args.to, BigInt(log.blockNumber));
      if (ev.eventName === "PassUpdate") await issuer.onPassUpdate(ev.args.tokenId);
      if (ev.eventName === "BatchPassUpdate") await issuer.onPassUpdate(ev.args.fromTokenId, ev.args.toTokenId); // inclusive
    } catch {
      /* not one of ours */
    }
  }
  after(() => issuer.updatesSettled()); // next/server; on Workers, ctx.waitUntil(issuer.updatesSettled())
  return new Response(null, { status: 200 });
}
```

- `onTransfer` is idempotent and does nothing for a token it never issued, so redelivery is safe. Give it the log's block: a log delivered late, from before the block the current pass is dated with, then changes nothing (without the block it would retire the pass of a seller who bought back and claimed again).
- A missed or late webhook degrades hygiene, never authorization: the fresh ownership read refuses the previous owner's links until rotation catches up. Still, backfill after an outage (for example with `@erc8426/client`'s `getPassUpdates` and a `Transfer` log query from the last processed block).
- Answer quickly and let the provider retry on failure; pushes that fail are reported through the issuer's `onError`, not thrown.
- Several `PassUpdate` logs for one pass in one delivery cost one render then and one when the pass's interval ends, not one each (the issuer's rate per pass). The later one is marked as owed in the store before `onPassUpdate` returns, so answering the provider at once loses nothing: this function's timer makes it if the function is still there (`after` or `waitUntil` with `issuer.updatesSettled()` keeps it), and a cron that calls `issuer.sendOwed()` makes it otherwise.
