import { describe, expect, it } from "vitest";
import { getAddress, isAddressEqual, recoverMessageAddress, type Address } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { TokenRef } from "@erc8426/core";
import type { ControllerReader, CreateIssuerOptions, PassRecord, SignatureVerifier } from "@erc8426/issuer";

import { FakeChain, buildHarness, newSigner, proof, type Harness } from "./helpers.js";

/// Review round 3 (reviewer 3): the claim that rotates a pass its account
///  already holds, under the ERC-1155 binding and under ERC-721, at the
///  level of the issuer with a chain the test steers.
///
///  issuer.ts holds that rotation to the block the pass is dated with (a
///  `refuseIfBehind` before each of the two `reclaimRotates` rotations,
///  added at 10:25 on 2026-12-07). With the ERC-1155 one removed in memory,
///  no test of packages/issuer/test or of the e2e files for contract
///  accounts failed (tests/e2e/review3-reclaim-behind.test.ts covers ERC-721
///  only). These do: each "behind" test below fails with its line removed.

const ID = "77";

/// Balances per id and account (ERC-1155) or an owner (ERC-721), and a head
///  the reader names.
class Chain1155 extends FakeChain {
  head = 100n;
  balances = new Map<string, bigint>();
  setBalance(id: string, account: Address, balance: bigint): void {
    this.balances.set(`${id}:${account.toLowerCase()}`, balance);
  }
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
  async balanceOf(token: TokenRef, account: Address): Promise<bigint> {
    this.reads++;
    return this.balances.get(`${token.tokenId}:${account.toLowerCase()}`) ?? 0n;
  }
  override async ownerOf(): Promise<Address | null> {
    throw new Error("ownerOf must never be read under the ERC-1155 binding");
  }
}
class Chain721 extends FakeChain {
  head = 100n;
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
}

/// A contract account: whoever `controller` is signs for it. `asOf` puts the
///  verifier itself behind the change of control, as a node that has not
///  reached it is: it then vouches for the previous controller, at any block
///  below the change.
function contractAccount() {
  let controller: Address | null = null;
  let previous: Address | null = null;
  let changedAt = 0n;
  let verifierBehind = false;
  const verifier: SignatureVerifier = {
    async verify({ message, signature, blockNumber }) {
      const signer = await recoverMessageAddress({ message, signature });
      const old = verifierBehind && (blockNumber === undefined || blockNumber < changedAt);
      const who = old ? previous : controller;
      return who !== null && isAddressEqual(signer, who);
    },
  };
  return {
    verifier,
    handTo(next: Address, atBlock: bigint) {
      previous = controller;
      controller = next;
      changedAt = atBlock;
    },
    behind(on: boolean) {
      verifierBehind = on;
    },
  };
}

async function claimAs(h: Harness, account: Address, signer: PrivateKeyAccount, tokenId: string): Promise<Response> {
  const res = await h.get(`/wallet-pass/${tokenId}/challenge?address=${account}`);
  expect(res.status).toBe(200);
  const { message } = (await res.json()) as { message: string };
  return h.get(`/wallet-pass/${tokenId}`, proof({ message, signature: await signer.signMessage({ message }) }));
}

const ACCOUNT = getAddress("0x00000000000000000000000000000000000acc01");
const nullController: ControllerReader = async () => null;

for (const [name, option] of [
  ["contractAccounts.rotateOnReclaim", { rotateOnReclaim: true }],
  ["contractAccounts.readController answering null", { readController: nullController }],
] as const) {
  for (const standard of ["erc1155", "erc721"] as const) {
    describe(`review 3: ${name}, ${standard}: a reclaim that rotates is held to the block the pass is dated with`, () => {
      function setup() {
        const account = contractAccount();
        const chain = standard === "erc1155" ? new Chain1155() : new Chain721();
        const overrides: Partial<CreateIssuerOptions> = { chain, verifier: account.verifier, contractAccounts: option, ...(standard === "erc1155" ? { standard } : {}) };
        const h = buildHarness(overrides);
        if (chain instanceof Chain1155) chain.setBalance(ID, ACCOUNT, 1n);
        else chain.setOwner(ID, ACCOUNT);
        const recordOf = (): Promise<PassRecord | null> => h.issuer.stores.passes.get(standard === "erc1155" ? `${ID}:${ACCOUNT.toLowerCase()}` : ID);
        return { account, chain, h, recordOf };
      }

      it("the previous controller, answered by a node behind the change, is refused 503 and the new controller's pass stands", async () => {
        const { account, chain, h, recordOf } = setup();
        const alice = newSigner();
        const bob = newSigner();
        account.handTo(alice.address, 0n);
        chain.head = 100n;
        expect((await claimAs(h, ACCOUNT, alice, ID)).status).toBe(200);
        const first = (await recordOf())!.serial;

        // Control passes to Bob at block 110; he claims at 120 and the pass rotates for him.
        account.handTo(bob.address, 110n);
        chain.head = 120n;
        expect((await claimAs(h, ACCOUNT, bob, ID)).status).toBe(200);
        const bobs = (await recordOf())!;
        expect(bobs.serial).not.toBe(first);

        // Alice again, every answer from a node at block 105: it names 105
        // as the head and still validates her there.
        account.behind(true);
        chain.head = 105n;
        const res = await claimAs(h, ACCOUNT, alice, ID);
        expect(res.status).toBe(503);
        expect(((await res.json()) as { error: string }).error).toBe("read_failed");
        expect((await recordOf())!.serial).toBe(bobs.serial);

        // The same node, at the head: she is refused as the stranger she now is.
        account.behind(false);
        chain.head = 121n;
        expect((await claimAs(h, ACCOUNT, alice, ID)).status).toBe(401);
        expect((await recordOf())!.serial).toBe(bobs.serial);
      });

      it("the controller's own repeat claim at the head still rotates (the option's cost)", async () => {
        const { account, chain, h, recordOf } = setup();
        const alice = newSigner();
        account.handTo(alice.address, 0n);
        chain.head = 100n;
        expect((await claimAs(h, ACCOUNT, alice, ID)).status).toBe(200);
        const first = (await recordOf())!.serial;
        chain.head = 101n;
        expect((await claimAs(h, ACCOUNT, alice, ID)).status).toBe(200);
        expect((await recordOf())!.serial).not.toBe(first);
      });
    });
  }
}
