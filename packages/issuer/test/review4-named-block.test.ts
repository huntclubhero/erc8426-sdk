import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, createPublicClient, getAddress, http, type Address, type Hex } from "viem";
import type { TokenRef } from "@erc8426/core";
import { STATICCALL_RAN_MARKER, VerifierUnavailable, erc6551Controller, publicClientSignatureVerifier, staticCallNoLookup } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof } from "./helpers.js";

/// Review round 4 (reviewer 4): a node asked at a block it has NOT reached.
///
///  authorize.ts rests the second signature check on this sentence: "A node
///  cannot answer at a block it has not reached, so a node that lags behind
///  a change of control fails the read (503)". Most nodes do refuse (geth
///  and its family: -32000 "header not found", -32001 "block not found").
///  Some answer. Asked on 2026-12-07 for an eth_call at their own head + 5,
///  with the SDK's own forwarder call and with a plain call that has a `to`:
///   - ApeChain (rpc.apechain.com):       {"result": null}
///   - Flow EVM and Harmony:              {"result": "0x"}
///   - HyperEVM:                          the answer of its newest state
///  (scratch probe-null-result.mjs and probe-future-block.mjs; 5 of 36 public
///  nodes answered, 31 refused).
///
///  History. At 12:46:25 three tests here asserted the wrong behaviour,
///  marked BAD, and passed: both answers made an honest contract account's
///  claim 401 signature_invalid (the `null` through a TypeError), and
///  erc6551Controller read both as `null`, an account with no controller.
///  staticCall.ts was changed at 12:48:20: the forwarder now returns a marker
///  in front of what the target returned, and an answer without it is no
///  answer. Those tests are marked (regression) and assert the fixed
///  behaviour. What no single call can tell (HyperEVM's kind) is the last
///  test, marked LIMIT.

const YES = `0x1626ba7e${"0".repeat(56)}` as Hex;
const RAN = (data: Hex = "0x") => concatHex([STATICCALL_RAN_MARKER, data]);
const ACCOUNT = getAddress("0x00000000000000000000000000000000000c0de7");

let server: Server;
let url: string;
/// What the node answers an eth_call at a NUMBERED block with: an error, or
///  the `result` member. At `latest` the account says YES.
let atNumber: { error: Record<string, unknown> } | { result: unknown } = { result: null };
/// Answers for the next calls at a numbered block, taken before `atNumber`: a node that catches up.
const first: ({ error: Record<string, unknown> } | { result: unknown })[] = [];
const asked: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: unknown[] };
      res.setHeader("content-type", "application/json");
      if (method !== "eth_call") return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" }));
      const block = String(params[1]);
      asked.push(block);
      if (block === "latest") return res.end(JSON.stringify({ jsonrpc: "2.0", id, result: RAN(YES) }));
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...(first.shift() ?? atNumber) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const client = () => createPublicClient({ transport: http(url, { retryCount: 0 }) });

class HeadChain extends FakeChain {
  head = 100n;
  async blockNumber(): Promise<bigint> {
    return this.head;
  }
  override async ownerOf(token: TokenRef): Promise<Address | null> {
    return super.ownerOf(token);
  }
}

/// An honest contract account's claim: the account says YES at `latest`
///  (the first check), and the floor checks again at the head the reader
///  names (block 100), where the node answers `atNumber`.
async function claim(): Promise<{ status: number; error?: string }> {
  const chain = new HeadChain();
  const h = buildHarness({ chain, publicClient: client() as never });
  chain.setOwner(TOKEN_ID, ACCOUNT);
  const challenge = (await (await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${ACCOUNT}`)).json()) as { message: string };
  const signature = await newSigner().signMessage({ message: challenge.message });
  const res = await h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message: challenge.message, signature }));
  return { status: res.status, ...(res.status === 200 ? {} : { error: ((await res.json()) as { error: string }).error }) };
}

const anySignature = `0x${"11".repeat(65)}` as Hex;

describe("review 4: the second signature check, at a head another node named, answered by a node that has not reached it", () => {
  it("control: a node that REFUSES the block (geth: -32000 header not found) is 503 read_failed, and one that has it admits the holder", async () => {
    atNumber = { error: { code: -32000, message: "header not found" } };
    expect(await claim()).toEqual({ status: 503, error: "read_failed" });
    atNumber = { result: RAN(YES) };
    expect(await claim()).toEqual({ status: 200 });
  });

  it("(regression, staticCall.ts 12:48:20) a node that answers `result: null` (ApeChain's public RPC, live) is 503 read_failed, tried three times, never a verdict", async () => {
    atNumber = { result: null };
    asked.length = 0;
    // At 12:46:25: 401 signature_invalid after one try (a TypeError inside the verifier).
    expect(await claim()).toEqual({ status: 503, error: "read_failed" });
    expect(asked).toEqual(["latest", "0x64", "0x64", "0x64"]);
    await expect(staticCallNoLookup(client(), ACCOUNT, "0x1626ba7e", { blockNumber: 100n })).rejects.toThrow(/did not run/);
    await expect(publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message: "m", signature: anySignature, blockNumber: 100n })).rejects.toBeInstanceOf(VerifierUnavailable);
  });

  it("(regression, staticCall.ts 12:48:20) a node that answers `result: \"0x\"` (Flow EVM and Harmony, live) is 503 read_failed too", async () => {
    atNumber = { result: "0x" };
    // At 12:46:25: 401 signature_invalid (the empty answer read as \"the account said nothing\").
    expect(await claim()).toEqual({ status: 503, error: "read_failed" });
    await expect(publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message: "m", signature: anySignature, blockNumber: 100n })).rejects.toBeInstanceOf(VerifierUnavailable);
  });

  it("the retry does its work: `null` once, or `0x` twice, and then the node has the block: the holder is admitted on the same proof", async () => {
    atNumber = { result: RAN(YES) };
    first.push({ result: null });
    asked.length = 0;
    expect(await claim()).toEqual({ status: 200 });
    expect(asked).toEqual(["latest", "0x64", "0x64"]);
    first.push({ result: "0x" }, { result: "0x" });
    asked.length = 0;
    expect(await claim()).toEqual({ status: 200 });
    expect(asked).toEqual(["latest", "0x64", "0x64", "0x64"]);
  });

  it("an answer that carries anything but the marker first is no answer either: the bare yes word, an address (what Aurora returns for a call with no `to`), a marker cut short", async () => {
    for (const result of [YES, "0xbd770416a3345f91e4b34576cb804a576fa48eb1", STATICCALL_RAN_MARKER.slice(0, 40)]) {
      atNumber = { result };
      await expect(publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message: "m", signature: anySignature, blockNumber: 100n }), String(result)).rejects.toBeInstanceOf(VerifierUnavailable);
    }
  });

  it("the marker alone is \"the call ran and the target returned nothing\": a plain no for the verifier", async () => {
    atNumber = { result: RAN() };
    expect(await staticCallNoLookup(client(), ACCOUNT, "0x1626ba7e", { blockNumber: 100n })).toEqual({ reverted: false, data: "0x" });
    expect(await publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message: "m", signature: anySignature, blockNumber: 100n })).toBe(false);
    // The marker in capitals (a node that answers hex in upper case) is the marker.
    atNumber = { result: `0x${RAN(YES).slice(2).toUpperCase()}` };
    expect(await publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message: "m", signature: anySignature, blockNumber: 100n })).toBe(true);
  });

  /// docs/security.md, "An answer has to prove the call ran": "a node that
  ///  answers from another block's state whatever block is named cannot be
  ///  told by any single call; behind such a provider the lag protections are
  ///  only as good as its nodes are in step." HyperEVM's public RPC did that
  ///  on 2026-12-07 (asked at its head + 5 and + 1000 it answered as at its
  ///  newest block, marker and all).
  it("DOCUMENTED LIMIT: a node that answers from another block's state whatever block is named cannot be told by any single call: it vouches from its own state", async () => {
    // The lagging node still has the previous controller's yes, and says so, with the marker, at the block it was asked for and has not reached.
    atNumber = { result: RAN(YES) };
    expect(await claim()).toEqual({ status: 200 });
  });
});

describe("review 4: erc6551Controller at a named block, answered by a node that has not reached it", () => {
  it("control: a node that refuses the block is a throw", async () => {
    atNumber = { error: { code: -32001, message: "block not found: 0x64" } };
    await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, { blockNumber: 100n })).rejects.toThrow();
  });

  it("(regression, staticCall.ts 12:48:20) `result: null` and `result: \"0x\"` are a throw, where both read as `null`, an account with no controller, at 12:46:25", async () => {
    atNumber = { result: null };
    await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, { blockNumber: 100n })).rejects.toThrow(/did not run/);
    atNumber = { result: "0x" };
    await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, { blockNumber: 100n })).rejects.toThrow(/did not run/);
    // The marker alone: the call ran, the account answered nothing, so it is not a token bound account.
    atNumber = { result: RAN() };
    expect(await erc6551Controller(client(), { chainId: 1 })(ACCOUNT, { blockNumber: 100n })).toBe(null);
  });

  it("LIMIT: through a client with readContract only there is no forwarder and so no proof: both answers still read as `null`", async () => {
    const viemClient = client();
    const standIn = { readContract: (p: never) => viemClient.readContract(p) };
    for (const result of [null, "0x"]) {
      atNumber = { result };
      expect(await erc6551Controller(standIn, { chainId: 1 })(ACCOUNT, { blockNumber: 100n }), String(result)).toBe(null);
    }
  });
});
