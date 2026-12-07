// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseEventLogs, type Abi, type Address } from "viem";
import { walletPassAbi, type PassContext, type PassFileProvider } from "@erc8426/core";
import { createWalletPassClient, normalizePassUpdateLog } from "@erc8426/client";
import { createIssuer, type Issuer } from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// A collection that moves its pass endpoint (`setPassBaseURI`): what a
///  client and an issuer do about it, as the contracts stand today.
///
///  The contracts emit `PassBaseURIUpdated` (their own event) and
///  `BatchPassUpdate(0, type(uint256).max)` (the standard's), so a listener
///  that knows only the standard learns that every `passURI` moved. The
///  SDK's own client needs no signal: it keeps nothing, and reads `passURI`
///  from the chain on every use. An issuer that watches the collection
///  takes the whole-collection signal from its store index.

const DAY = 86_400;

let chain: Chain;
let oldServer: HttpServer, newServer: HttpServer;
let oldIssuer: Issuer, newIssuer: Issuer;
let petPass: { address: Address; abi: Abi };
let deployer: Actor, owner: Actor;

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

function issuerAt(server: HttpServer): Issuer {
  const issuer = createIssuer({
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    publicClient: chain.publicClient,
    providers: [preview],
    render: ({ serial }) => ({ serial, organizationName: "Pets", description: "Pet", title: "Pet" }),
    actions: {},
    onWarning: () => undefined,
  });
  server.setHandler((r) => issuer.handler(r));
  return issuer;
}

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, owner] = await Promise.all([newActor(chain), newActor(chain)]);
  [oldServer, newServer] = await Promise.all([startServer(), startServer()]);
  petPass = await deploy(chain, deployer, "PetPass", [`${oldServer.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [owner.address]);
  oldIssuer = issuerAt(oldServer);
  newIssuer = issuerAt(newServer);
}, 120_000);

afterAll(async () => {
  await oldServer?.close();
  await newServer?.close();
  await chain?.stop();
});

describe("the pass base URI moves", () => {
  it("one client, kept across the move, resolves the manifest from the old endpoint and then from the new one", async () => {
    const client = createWalletPassClient({ publicClient: chain.publicClient });
    const token = { contract: petPass.address, tokenId: 1n };
    const before = await client.getManifest(token, { signer: owner.account });
    expect(before.url.startsWith(oldServer.baseUrl)).toBe(true);
    expect(before.manifest.formats.preview!.startsWith(oldServer.baseUrl)).toBe(true);
    expect((await oldIssuer.stores.passes.get("1"))?.lastIssuedTo).toBe(owner.address);
    expect(await newIssuer.stores.passes.get("1")).toBeNull();

    const receipt = await send(chain, deployer, petPass.address, petPass.abi, "setPassBaseURI", [`${newServer.baseUrl}/wallet-pass/`]);

    // No signal was needed: the same client reads passURI again.
    const after = await client.getManifest(token, { signer: owner.account });
    expect(after.url.startsWith(newServer.baseUrl)).toBe(true);
    expect(after.manifest.formats.preview!.startsWith(newServer.baseUrl)).toBe(true);
    expect((await newIssuer.stores.passes.get("1"))?.lastIssuedTo).toBe(owner.address);

    // What the contract says about the move: its own event, then the
    // standard's signal over the whole id space.
    const updates = parseEventLogs({ abi: walletPassAbi, logs: receipt.logs });
    expect(updates.map((u) => u.eventName)).toEqual(["BatchPassUpdate"]);
    expect(updates[0]!.args).toMatchObject({ fromTokenId: 0n, toTokenId: (1n << 256n) - 1n });
    expect(receipt.logs).toHaveLength(2);

    // The client's own normalizer reads it as a batch notice for everything.
    const notice = normalizePassUpdateLog(updates[0] as never);
    expect(notice).toMatchObject({ kind: "batch", tokenIds: { from: 0n, to: (1n << 256n) - 1n } });

    // An issuer handed that signal refreshes the passes it issued and no
    // others: the old issuer has pet #1 on record.
    const range = updates[0]!.args as { fromTokenId: bigint; toTokenId: bigint };
    const summary = await oldIssuer.onPassUpdate(range.fromTokenId, range.toTokenId);
    expect(summary).toMatchObject({ updated: 1, burned: [], rotated: [] });
  });
});
