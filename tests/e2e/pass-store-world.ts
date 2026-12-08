// SPDX-License-Identifier: MIT
// Shared by the pass-store and account-owners-dates tests: one account with owners that differ by block, a
// simulated chain, and any number of issuer instances, each with its own node.
// ISSUER_SRC names another checkout's packages/issuer/src/index.ts (0.7.0) to
// run the same test against it.
import { pathToFileURL } from "node:url";
import { recoverMessageAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { proofHeaders } from "@erc8426/core";
import type * as IssuerModule from "@erc8426/issuer";
import type { CreateIssuerOptions, IssuerStores } from "@erc8426/issuer";

export const lib: typeof IssuerModule = process.env.ISSUER_SRC ? await import(/* @vite-ignore */ pathToFileURL(process.env.ISSUER_SRC).href) : await import("@erc8426/issuer");
export const is070 = !("contractAccountController" in lib);

export const CONTRACT = "0x00000000000000000000000000000000000C0117" as Address;
export const SAFE = "0x00000000000000000000000000000000000Acc07" as Address;
export const person = () => privateKeyToAccount(generatePrivateKey());
export type Person = ReturnType<typeof person>;
export const LINK_SECRET = "zz-final-link-secret-0123456789-0123456789";

export interface Block {
  /// Who holds the token in this block.
  holder: Address;
  /// Owners of SAFE in this block.
  owners: Person[];
  threshold?: number;
}
export function simulated(first: Block) {
  // blocks[n] is the state of block n + 1.
  const blocks: Block[] = [first];
  const counts = { node: 0 };
  return {
    counts,
    head: () => BigInt(blocks.length),
    mine: (change: Partial<Block> = {}) => void blocks.push({ ...blocks.at(-1)!, ...change }),
    at: (block: bigint) => blocks[Number(block) - 1]!,
    /// The options of an issuer whose node is at `node.at` (null: at the head).
    node(owners = true) {
      const node = { at: null as bigint | null };
      const here = () => node.at ?? BigInt(blocks.length);
      const state = (block?: bigint) => {
        counts.node++;
        if (block !== undefined && block > here()) throw new lib.VerifierUnavailable("block not reached");
        return blocks[Number(block ?? here()) - 1]!;
      };
      const options: Partial<CreateIssuerOptions> = {
        chain: {
          blockNumber: async () => (counts.node++, here()),
          ownerOf: async (_t, b) => state(b).holder,
          balanceOf: async (_t, a, b) => (state(b).holder.toLowerCase() === a.toLowerCase() ? 1n : 0n),
        },
        verifier: {
          verify: async ({ address, message, signature, blockNumber }) => {
            const s = state(blockNumber);
            const who = await recoverMessageAddress({ message, signature });
            return address.toLowerCase() === SAFE.toLowerCase() ? s.owners.some((o) => o.address === who) : who.toLowerCase() === address.toLowerCase();
          },
        },
        ...(owners
          ? {
              contractAccounts: {
                readController: async (account: Address, { blockNumber }: { blockNumber?: bigint }) => {
                  const s = state(blockNumber);
                  if (account.toLowerCase() !== SAFE.toLowerCase()) return null;
                  return { controller: null, owners: { list: s.owners.map((o) => o.address), threshold: s.threshold ?? 1 } };
                },
              } as CreateIssuerOptions["contractAccounts"],
            }
          : {}),
      };
      return { node, options };
    },
  };
}

export function issuerOver(stores: IssuerStores, options: Partial<CreateIssuerOptions>, standard: "erc721" | "erc1155" = "erc721") {
  const told: string[] = [];
  const issuer = lib.createIssuer({
    domain: "pass.example",
    baseUrl: "https://pass.example",
    chainId: 31337,
    contract: CONTRACT,
    standard,
    mode: "gated",
    repeat: false,
    rateLimit: false as never,
    linkSecret: LINK_SECRET,
    stores,
    providers: [{ format: "preview", notifyUpdate: async () => {}, passFile: async () => ({ body: "pass", contentType: "text/plain" }) }],
    actions: options.mode === "public" ? {} : { stamp: { description: "S", capability: true, bound: "Idempotent; moves no value", execute: () => ({ ok: true }) } },
    ...(options.mode === "public" ? {} : { capability: { enabled: true } }),
    updateRate: false,
    render: ({ serial, supersededReason }) => (supersededReason && told.push(supersededReason), { serial, organizationName: "O", description: "D", title: "T" }),
    onError: () => {},
    onWarning: () => {},
    ...options,
  });
  const id = 1n;
  return {
    issuer,
    told,
    async claim(account: Address, by: Person) {
      const { message } = await issuer.issueChallenge({ tokenId: id, account });
      const signature: Hex = await by.signMessage({ message });
      const res = await issuer.handler(new Request(issuer.passUri(id), { headers: proofHeaders({ message, signature }) }));
      const body = (await res.json()) as { error?: string; formats?: { preview: string } };
      return { status: res.status, url: body.formats?.preview, error: body.error };
    },
    /// The public manifest.
    async visit() {
      const res = await issuer.handler(new Request(issuer.passUri(id)));
      const body = (await res.json()) as { error?: string; formats?: { preview: string } };
      return { status: res.status, url: body.formats?.preview, error: body.error };
    },
    get: async (url: string) => (await issuer.handler(new Request(url))).status,
  };
}
