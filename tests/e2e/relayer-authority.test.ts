// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { zeroAddress, type Abi, type Address } from "viem";
import type { PassContext, PassFileProvider } from "@erc8426/core";
import { createWalletPassClient } from "@erc8426/client";
import { ActionError, createIssuer, isRevert, memoryStores, publicClientChainReader, type CreateIssuerOptions, type Issuer } from "@erc8426/issuer";

import { deploy, newActor, send, startAnvil, startServer, type Actor, type Chain, type HttpServer } from "./harness.js";

/// `capability.relayer`: the relayer that sends capability actions must not
///  also hold the holder's own authority over the token. A holder who
///  approves the relayer (one `setApprovalForAll`) has, on a contract that
///  lets an approved account act outside the action's bound, lifted that
///  bound from every bearer link; and on any ERC-721 the relayer key can now
///  move the token. The issuer reads the approvals before each capability
///  action and refuses while the relayer has them.

const DAY = 86_400;

let chain: Chain;
let server: HttpServer;
let issuer: Issuer;
let petPass: { address: Address; abi: Abi };
let deployer: Actor, operator: Actor, owner: Actor;
let client: ReturnType<typeof createWalletPassClient>;
const errors: unknown[] = [];

const preview: PassFileProvider = {
  format: "preview",
  async passFile(ctx: PassContext) {
    return { body: JSON.stringify(ctx.content), contentType: "application/json" };
  },
};

const token = () => ({ contract: petPass.address, tokenId: 1n });
const cares = async () => ((await chain.publicClient.readContract({ ...petPass, functionName: "pet", args: [1n] })) as { cares: number }).cares;
const post = (url: string) => fetch(url, { method: "POST" });
const feedLink = async () => (await issuer.capabilityLinksFor("1")).feed!;

function options(more: Partial<CreateIssuerOptions> = {}): CreateIssuerOptions {
  return {
    domain: server.domain,
    baseUrl: server.baseUrl,
    chainId: chain.publicClient.chain!.id,
    contract: petPass.address,
    mode: "gated",
    repeat: false,
    stores: memoryStores(),
    linkSecret: "relayer-authority-e2e-link-secret-0123456789abcdef",
    publicClient: chain.publicClient,
    providers: [preview],
    capability: { enabled: true, relayer: operator.address },
    render: ({ serial, links }) => ({
      serial,
      organizationName: "Pets",
      description: "Pet",
      title: "Pet",
      links: Object.entries(links).map(([key, url]) => ({ key, label: key, url })),
    }),
    actions: {
      feed: {
        description: "Feed the pet",
        capability: true,
        bound: "At most 4 feeds per pet per day; enforced on chain by BoundedAction; moves no value; cannot transfer, burn or approve.",
        execute: async ({ token: t }) => {
          try {
            const receipt = await send(chain, operator, petPass.address, petPass.abi, "feed", [BigInt(t.tokenId)]);
            return { tx: receipt.transactionHash };
          } catch (e) {
            if (!isRevert(e)) throw e;
            throw new ActionError(429, "bounded_action_refused", (e as Error).message.split("\n")[0]);
          }
        },
      },
    },
    onError: (e) => errors.push(e),
    ...more,
  };
}

beforeAll(async () => {
  chain = await startAnvil();
  [deployer, operator, owner] = await Promise.all([newActor(chain), newActor(chain), newActor(chain)]);
  server = await startServer();
  petPass = await deploy(chain, deployer, "PetPass", [`${server.baseUrl}/wallet-pass/`, deployer.address, BigInt(3 * DAY)]);
  await send(chain, deployer, petPass.address, petPass.abi, "setActionOperator", [operator.address, true]);
  await send(chain, deployer, petPass.address, petPass.abi, "mint", [owner.address]);
  issuer = createIssuer(options());
  server.setHandler((r) => issuer.handler(r));
  client = createWalletPassClient({ publicClient: chain.publicClient });
  await client.getManifest(token(), { signer: owner.account });
}, 120_000);

afterAll(async () => {
  await server?.close();
  await chain?.stop();
});

describe("capability.relayer", () => {
  it("a plain relayer acts for the link", async () => {
    const before = await cares();
    expect((await post(await feedLink())).status).toBe(200);
    expect(await cares()).toBe(before + 1);
  });

  it("refuses the link with 409 relayer_has_authority while the relayer is approved for all, and sends nothing", async () => {
    await send(chain, owner, petPass.address, petPass.abi, "setApprovalForAll", [operator.address, true]);
    const before = await cares();
    const res = await post(await feedLink());
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; message: string };
    expect(body.error).toBe("relayer_has_authority");
    expect(body.message).toContain("approved for all");
    expect(await cares()).toBe(before);
  });

  it("does not refuse the signed path: there the holder signs for the action", async () => {
    const before = await cares();
    const { status } = await client.signedAction({ token: token(), action: "feed", signer: owner.account });
    expect(status).toBe(200);
    expect(await cares()).toBe(before + 1);
  });

  it("acts again once the holder removes the approval, with the same link", async () => {
    await send(chain, owner, petPass.address, petPass.abi, "setApprovalForAll", [operator.address, false]);
    const before = await cares();
    expect((await post(await feedLink())).status).toBe(200);
    expect(await cares()).toBe(before + 1);
  });

  it("refuses while the relayer is approved for the one token", async () => {
    await send(chain, owner, petPass.address, petPass.abi, "approve", [operator.address, 1n]);
    const res = await post(await feedLink());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { message: string }).message).toContain("approved for this token");
    await send(chain, owner, petPass.address, petPass.abi, "approve", [zeroAddress, 1n]);
    expect((await post(await feedLink())).status).toBe(200);
  });

  it("a browser that posted the confirm form is told why, in words", async () => {
    await send(chain, owner, petPass.address, petPass.abi, "setApprovalForAll", [operator.address, true]);
    const res = await fetch(await feedLink(), { method: "POST", headers: { accept: "text/html", "content-type": "application/x-www-form-urlencoded" }, body: "" });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("Remove that approval");
    await send(chain, owner, petPass.address, petPass.abi, "setApprovalForAll", [operator.address, false]);
  });

  it("an approval read that cannot be taken is 503 read_failed, never a verdict", async () => {
    const real = publicClientChainReader(chain.publicClient);
    const broken = createIssuer(
      options({
        stores: issuer.stores,
        chain: {
          ...real,
          isApprovedForAll: async () => {
            throw new Error("rpc unreachable");
          },
        },
      }),
    );
    server.setHandler((r) => broken.handler(r));
    const before = await cares();
    const res = await post(await feedLink());
    expect(res.status).toBe(503);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    expect(await cares()).toBe(before);
    server.setHandler((r) => issuer.handler(r));
  });

  it("is refused at startup when it cannot work", () => {
    const real = publicClientChainReader(chain.publicClient);
    const { getApproved: _g, isApprovedForAll: _i, ...bare } = real;
    const { publicClient: _p, ...noClient } = options();
    expect(() => createIssuer({ ...noClient, chain: bare })).toThrow(/getApproved and isApprovedForAll/);
    expect(() => createIssuer(options({ capability: { enabled: true, relayer: "0x1234" as Address } }))).toThrow(/capability.relayer/);
    expect(() => createIssuer(options({ capability: { enabled: true, relayer: [] } }))).toThrow(/lists no address/);
  });

  it("without the option nothing is read and nothing is refused (on the fixed contract the bound still holds)", async () => {
    const plain = createIssuer(options({ stores: issuer.stores, capability: { enabled: true } }));
    server.setHandler((r) => plain.handler(r));
    await send(chain, owner, petPass.address, petPass.abi, "setApprovalForAll", [operator.address, true]);
    // An approved relayer on a PetPass built from this version is still an
    // operator, so the on-chain bound of 4 feeds per window refuses the
    // rest whatever the issuer does.
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post(await feedLink())).status);
    expect(statuses.filter((s) => s === 200).length).toBeLessThanOrEqual(4);
    expect(statuses.at(-1)).toBe(429);
    server.setHandler((r) => issuer.handler(r));
  });

  it("reported no issuer errors", () => {
    expect(errors).toEqual([]);
  });
});
