import { expect } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { ControllerReader, CreateIssuerOptions, IssuerStores, PassRecord, SignatureVerifier } from "@erc8426/issuer";

import { TOKEN_ID, buildHarness, proof, type Harness } from "./helpers.js";
import { History, History1155, ID } from "./older-reads-world.js";

/// Shared by the control tests of 0.9.0: a contract account that holds the
///  token throughout, and whose controller changes at a block. Every read of
///  control, and every signature check, is answered by the state of its
///  block, through the nodes of the chain in older-reads-world.ts.

export const ACCOUNT = getAddress("0x00000000000000000000000000000000000acc90");
export const CONTROL_CHANGED_WORDS = "Control of this account has changed. Add the pass again from the account.";

export type Controlled = ReturnType<typeof controlled>;

export function controlled(
  options: {
    standard?: "erc721" | "erc1155";
    /// False: the reader names no head (as a `blockTag` of "safe" or
    ///  "finalized", or a ChainReader with no `blockNumber`).
    head?: boolean;
    /// False: the issuer is built without `contractAccounts.readController`.
    reader?: boolean;
    stores?: IssuerStores;
    overrides?: Partial<CreateIssuerOptions>;
  } = {},
) {
  const is1155 = options.standard === "erc1155";
  const chain = is1155 ? new History1155() : new History();
  if (options.head === false) Object.defineProperty(chain, "blockNumber", { value: undefined });
  const steps: { from: bigint; controller: Address }[] = [];
  const reads: (bigint | undefined)[] = [];
  /// The next `times` reads of control are answered `as`, whatever the chain
  ///  says: one answer from a node that is in another state.
  const stray = { times: 0, as: null as Address | null };
  const controllerAt = (named: bigint | undefined): Address | null => {
    if (named !== undefined && named > chain.top - chain.behind.head) throw new Error("header not found");
    const block = named === undefined ? chain.top - chain.behind.tag : named;
    let controller: Address | null = null;
    for (const step of steps) if (step.from <= block) controller = step.controller;
    return controller;
  };
  const readController: ControllerReader = async (account, at) => {
    reads.push(at.blockNumber);
    if (stray.times > 0) {
      stray.times -= 1;
      return stray.as;
    }
    return isAddressEqual(account, ACCOUNT) ? controllerAt(at.blockNumber) : null;
  };
  // As an ERC-1271 check that follows the controller: whoever controls the
  // account in the state the check is taken in. Any other account signs
  // with its own key.
  const verifier: SignatureVerifier = {
    async verify({ address, message, signature, blockNumber }) {
      const signer = await recoverMessageAddress({ message, signature });
      if (!isAddressEqual(address, ACCOUNT)) return isAddressEqual(signer, address);
      const controller = controllerAt(blockNumber);
      return controller !== null && isAddressEqual(signer, controller);
    },
  };
  const h: Harness & { chain: History } = {
    ...buildHarness({
      chain,
      verifier,
      ...(is1155 ? { standard: "erc1155" as const } : {}),
      ...(options.stores ? { stores: options.stores } : {}),
      ...(options.reader === false ? {} : { contractAccounts: { readController } }),
      ...options.overrides,
    }),
    chain,
  };
  const id = is1155 ? ID : TOKEN_ID;
  if (is1155) chain.hold(90n, ACCOUNT, 1n);
  else chain.own(90n, ACCOUNT);
  const key = is1155 ? `${ID}:${ACCOUNT.toLowerCase()}` : TOKEN_ID;
  return {
    h,
    chain,
    id,
    reads,
    stray,
    /// From `block` on, `next` controls the account.
    handTo(next: Address, block: bigint) {
      steps.push({ from: block, controller: next });
      chain.mineTo(block);
    },
    /// The account's claim, signed by `signer`.
    async claimAs(signer: PrivateKeyAccount): Promise<{ res: Response; body: Record<string, any> }> {
      const challenge = await h.get(`/wallet-pass/${id}/challenge?address=${ACCOUNT}`);
      const { message } = (await challenge.json()) as { message: string };
      const res = await h.get(`/wallet-pass/${id}`, proof({ message, signature: await signer.signMessage({ message }) }));
      return { res, body: (await res.clone().json()) as Record<string, any> };
    },
    async record(): Promise<PassRecord> {
      const record = await h.issuer.stores.passes.get(key);
      expect(record).not.toBeNull();
      return record!;
    },
    /// The pass's capability links, as paths.
    async links(): Promise<Record<string, string>> {
      const out: Record<string, string> = {};
      const links = is1155 ? await h.issuer.capabilityLinksFor(id, ACCOUNT) : await h.issuer.capabilityLinksFor(id);
      for (const [action, url] of Object.entries(links)) out[action] = new URL(url).pathname;
      return out;
    },
    /// The cards that were told they are superseded.
    voided: (serial: string) => h.notified.filter((n) => n.ctx.content.serial === serial && n.ctx.content.voided === true),
  };
}

/// The answer the standard gives a request on a capability URL whose read
///  finds a change of control: 409, the issuer's own code, and words for a
///  person.
export async function expectControlChanged(res: Response): Promise<void> {
  expect(res.status).toBe(409);
  expect(res.headers.get("Retry-After")).toBeNull();
  const body = (await res.clone().json()) as { error: string; message?: string };
  expect(body.error).toBe("control_changed");
  expect(body.message).toBe(CONTROL_CHANGED_WORDS);
}
