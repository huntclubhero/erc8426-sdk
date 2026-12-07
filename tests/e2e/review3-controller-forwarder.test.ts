// SPDX-License-Identifier: MIT
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAddress, type Address } from "viem";
import { erc6551Controller } from "@erc8426/issuer";
import { deploy, newActor, send, startAnvil, type Actor, type Chain } from "./harness.js";

let chain: Chain;
let deployer: Actor, bob: Actor;
beforeAll(async () => {
  chain = await startAnvil();
  [deployer, bob] = await Promise.all([newActor(chain), newActor(chain)]);
}, 120_000);
afterAll(async () => {
  await chain?.stop();
});

describe("review 3: erc6551Controller through the deployless forwarder (staticCall.ts)", () => {
  it("a bound token that does not exist: null, read from the revert data; an existing one: its owner; an EOA: null; a contract with no code at the bound address: throws", async () => {
    const parent = await deploy(chain, deployer, "MockERC721", ["Parent", "PRNT"]);
    await send(chain, deployer, parent.address, parent.abi, "mint", [bob.address]);
    const live = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 1n])).address);
    const gone = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", [parent.address, 999n])).address);
    const nowhere = getAddress((await deploy(chain, deployer, "MockTokenBoundAccount", ["0x00000000000000000000000000000000000c0de9" as Address, 1n])).address);
    const read = erc6551Controller(chain.publicClient);
    const head = await chain.publicClient.getBlockNumber({ cacheTime: 0 });
    expect(await read(live, {})).toBe(bob.address);
    expect(await read(live, { blockNumber: head })).toBe(bob.address);
    expect(await read(gone, {})).toBeNull();
    expect(await read(gone, { blockNumber: head })).toBeNull();
    expect(await read(bob.address, {})).toBeNull();
    await expect(read(nowhere, {})).rejects.toThrow();
    // A block the node has not reached is a failed read, not "no controller".
    await expect(read(live, { blockNumber: head + 1_000_000n })).rejects.toThrow();
    // A block before the account existed: no code there, so no controller.
    expect(await read(live, { blockNumber: 0n })).toBeNull();
  });
});
