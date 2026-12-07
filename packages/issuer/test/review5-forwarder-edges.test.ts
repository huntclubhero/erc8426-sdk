import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { concatHex, createPublicClient, custom, encodeAbiParameters, encodeErrorResult, getAddress, http, isAddressEqual, pad, recoverMessageAddress, type Address, type Hex } from "viem";
import { tokenRef } from "@erc8426/core";
import { DELEGATE_REGISTRY_V2, FORWARD_STATICCALL, STATICCALL_RAN_MARKER, erc6551Controller, publicClientChainReader, publicClientSignatureVerifier, signedByOwnKey, staticCallNoLookup, type SignatureVerifier } from "@erc8426/issuer";

import { FakeChain, TOKEN_ID, buildHarness, newSigner, proof } from "./helpers.js";

/// Review round 5 (reviewer 5), 2026-12-07.
///
///  A real viem client over a real HTTP JSON-RPC server that plays one token
///  bound account: `token()` on ACCOUNT names (chain 1, BOUND, 42), and
///  `ownerOf(42)` on BOUND is whatever the test sets. The server understands
///  both routes: the forwarder (no `to`, answered with the marker in front)
///  and a plain call with a `to` (readContract).
///
///  History. Written at 13:02 against staticCall.ts of 12:48:20, with three
///  tests that passed while asserting behaviour the report called wrong
///  (marked BAD, all low). The source and the docs were changed at 13:07:26
///  and 13:08:17 in answer: the first is now marked (regression) and asserts
///  the fixed behaviour, the other two are marked LIMIT (the docs now state
///  them). The tests of the new branch in chain.ts `isNonexistentTokenRevert`
///  and of the readContract twin were added at 13:15 against that source.
///  The last two groups were added at 13:25 against staticCall.ts and
///  signature.ts of 13:17:40 (UnknownRpcError, and half a byte), with one
///  row marked BAD and one NOTE. Both files were changed at 13:27:18 in
///  answer: that row and that NOTE are now (regression) and assert the fixed
///  behaviour. One test added at 13:30 was marked BAD (low): the same number
///  alone was still believed on the readContract route (chain.ts
///  `revertEvidence`), where it could read as a burn. chain.ts was changed
///  at 13:30:18 in answer, and that test is now (regression).
///  Nothing here is marked BAD now.

const ACCOUNT = getAddress("0x00000000000000000000000000000000000c0de5");
const BOUND = getAddress("0x00000000000000000000000000000000000c0de6");
const NONEXISTENT = `0x7e273289${"2a".padStart(64, "0")}` as Hex;
const TOKEN_SELECTOR = "0xfc0c546a";
const OWNER_OF_SELECTOR = "0x6352211e";
const ownerOfCall = `${OWNER_OF_SELECTOR}${"2a".padStart(64, "0")}` as Hex;
const tokenAnswer = encodeAbiParameters([{ type: "uint256" }, { type: "address" }, { type: "uint256" }], [1n, BOUND, 42n]);
const reason = (text: string) => encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }], errorName: "Error", args: [text] });

type Reply = { status?: number; error?: unknown; result?: unknown };
let server: Server;
let url: string;
/// What `ownerOf(42)` on BOUND answers: the target's own return data, or a JSON-RPC error.
let ownerOf: { data: Hex } | { error: unknown; status?: number } = { data: "0x" };
/// When set: what the node answers EVERY eth_call with.
let everyCall: Reply | null = null;
/// The newest block this node has, and what it answers for an eth_call at a
///  numbered block above it (some public nodes do not refuse: see
///  review4-named-block.test.ts).
let nodeHead = 100n;
let unreached: Reply = { error: { code: -32000, message: "header not found" } };

beforeAll(async () => {
  const forwarder = FORWARD_STATICCALL.toLowerCase();
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const { id, method, params } = JSON.parse(text) as { id: number; method: string; params: [{ to?: string; data: string }, string] };
      res.setHeader("content-type", "application/json");
      const send = (reply: Reply) => {
        res.statusCode = reply.status ?? 200;
        res.end(JSON.stringify({ jsonrpc: "2.0", id, ...("error" in reply ? { error: reply.error } : { result: reply.result }) }));
      };
      if (method !== "eth_call") return send({ result: "0x1" });
      if (everyCall) return send(everyCall);
      const [call, block] = params;
      if (/^0x[0-9a-f]+$/i.test(block) && BigInt(block) > nodeHead) return send(unreached);
      const forwarded = !call.to && call.data.toLowerCase().startsWith(forwarder);
      const rest = forwarded ? call.data.slice(forwarder.length) : "";
      const target = (forwarded ? `0x${rest.slice(0, 40)}` : String(call.to)).toLowerCase();
      const data = forwarded ? `0x${rest.slice(40)}` : call.data;
      const returns = (d: Hex) => send({ result: forwarded ? concatHex([STATICCALL_RAN_MARKER, d]) : d });
      if (data.startsWith(TOKEN_SELECTOR) && target === ACCOUNT.toLowerCase()) return returns(tokenAnswer);
      if (data.startsWith(OWNER_OF_SELECTOR) && target === BOUND.toLowerCase()) return "data" in ownerOf ? returns(ownerOf.data) : send({ error: ownerOf.error, ...(ownerOf.status === undefined ? {} : { status: ownerOf.status }) });
      returns("0x");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const client = () => createPublicClient({ transport: http(url, { retryCount: 0 }) });
const standIn = () => {
  const viemClient = client();
  return { readContract: (p: never) => viemClient.readContract(p) };
};
const token = tokenRef(1, BOUND, "42", "erc721");

/// viem 2.21.0, as `node tests/viem-floor/run.mjs` installs it. The tests
///  that need it are SKIPPED (vitest says so) where that folder has no
///  node_modules, as in CI before the floor step: this file is a reviewer's
///  reproduction, not a suite test.
const floorViem = fileURLToPath(new URL("../../../tests/viem-floor/node_modules/viem/_esm/index.js", import.meta.url));
const hasFloor = existsSync(floorViem);
async function floorClientFactory() {
  const floor = (await import(/* @vite-ignore */ pathToFileURL(floorViem).href)) as typeof import("viem");
  const version = JSON.parse((await import("node:fs")).readFileSync(fileURLToPath(new URL("../../../tests/viem-floor/node_modules/viem/package.json", import.meta.url)), "utf8")).version;
  expect(version).toBe("2.21.0");
  return () => floor.createPublicClient({ transport: floor.http(url, { retryCount: 0 }) }) as never;
}
const said = async (run: () => Promise<unknown>) => {
  try {
    return String(await run());
  } catch {
    return "THROWS";
  }
};

describe("review 5: a revert that arrives inside an HTTP 500 answer, beside viem 2.21.0 (the floor)", () => {
  /// At 13:02 (staticCall.ts of 12:48:20) the three assertions marked
  ///  (regression) asserted the opposite, marked BAD, and passed: the
  ///  forwarder answered `{ reverted: true }` with no data, erc6551Controller
  ///  threw "ownerOf(42) on 0x... reverted", and the chain reader threw. The
  ///  revert was found in the HTTP error's `details`, and its data was looked
  ///  for only down the chain of causes, where viem 2.21.0 has none.
  it.skipIf(!hasFloor)("(regression, staticCall.ts and chain.ts 13:07:26) the revert keeps its data: a burned bound token is `null`, and a burned token is `null` through the chain reader, beside both copies of viem", async () => {
    const floorClient = await floorClientFactory();
    for (const status of [undefined, 500]) {
      ownerOf = { error: { code: 3, message: "execution reverted", data: NONEXISTENT }, ...(status === undefined ? {} : { status }) };
      for (const make of [client, floorClient]) {
        // (regression) for status 500 beside 2.21.0, each of the three.
        expect(await staticCallNoLookup(make(), BOUND, ownerOfCall), String(status)).toEqual({ reverted: true, revertData: NONEXISTENT });
        expect(await erc6551Controller(make(), { chainId: 1 })(ACCOUNT, {}), String(status)).toBe(null);
        expect(await publicClientChainReader(make()).ownerOf(token), String(status)).toBe(null);
      }
    }
    // And any other revert inside an HTTP 500 is still a failed read, never a burn.
    ownerOf = { error: { code: 3, message: "execution reverted: Pausable: paused", data: reason("Pausable: paused") }, status: 500 };
    for (const make of [client, floorClient]) {
      await expect(erc6551Controller(make(), { chainId: 1 })(ACCOUNT, {})).rejects.toThrow(/reverted/);
      await expect(publicClientChainReader(make()).ownerOf(token)).rejects.toThrow();
    }
    ownerOf = { data: "0x" };
  });
});

describe("review 5: the new branch of chain.ts isNonexistentTokenRevert (13:07:26): a revert viem did not name is a burn only by its own revert data", () => {
  /// `ownerOf` null is what the issuer voids a pass on, so this branch is
  ///  tried from the side that matters: what must NOT read as a burn.
  const rows: [string, { error: unknown; status?: number } | Reply, "null" | "THROWS"][] = [
    // Burns, in shapes viem's readContract does not name a revert.
    ["-32000 with the reason after the phrase and the old string as data", { error: { code: -32000, message: "execution reverted: ERC721: invalid token ID", data: reason("ERC721: invalid token ID") } }, "null"],
    ["Rootstock's wording with OpenZeppelin 5's error as data", { error: { code: -32015, message: "VM Exception while processing transaction: transaction reverted", data: NONEXISTENT } }, "null"],
    ["the data nested one level", { error: { code: -32000, message: "execution reverted", data: { message: "reverted", data: NONEXISTENT } } }, "null"],
    // Not burns.
    ["another revert (paused)", { error: { code: -32000, message: "execution reverted: Pausable: paused", data: reason("Pausable: paused") } }, "THROWS"],
    ["a revert with no data", { error: { code: -32000, message: "execution reverted" } }, "THROWS"],
    ["a revert whose message says nonexistent and whose data does not", { error: { code: -32000, message: "execution reverted: ERC721: invalid token ID", data: "0xdeadbeef" } }, "THROWS"],
    ["a missing block that carries data shaped like the nonexistent error", { error: { code: -32000, message: "header not found", data: NONEXISTENT } }, "THROWS"],
    ["a rate limit (-32005) that quotes the phrase and carries such data", { error: { code: -32005, message: "limit reached (the last answer was: execution reverted)", data: NONEXISTENT } }, "THROWS"],
    ["an HTTP 502 JSON body with no code that quotes the phrase and carries such data", { error: { message: "bad gateway: upstream said execution reverted", data: NONEXISTENT }, status: 502 }, "THROWS"],
    ["an HTTP 500 whose error has a code but is not a revert, with such data", { error: { code: -32603, data: NONEXISTENT }, status: 500 }, "THROWS"],
  ];

  it.skipIf(!hasFloor)("through publicClientChainReader.ownerOf beside viem 2.57.1 and beside viem 2.21.0", async () => {
    const floorClient = await floorClientFactory();
    for (const [what, answer, expected] of rows) {
      ownerOf = answer as { error: unknown; status?: number };
      expect(await said(() => publicClientChainReader(client()).ownerOf(token)), `${what}, viem 2.57.1`).toBe(expected);
      expect(await said(() => publicClientChainReader(floorClient()).ownerOf(token)), `${what}, viem 2.21.0`).toBe(expected);
      // The bound token of a token bound account, through `call`: the same verdicts.
      expect(await said(() => erc6551Controller(client(), { chainId: 1 })(ACCOUNT, {})), `${what}, bound token`).toBe(expected);
    }
    ownerOf = { data: "0x" };
  });
});

describe("review 5: the readContract twin of the marker: an HTTP 200 with `result: null` or `result: \"0x\"`", () => {
  /// The chain reader's methods all go through readContract, which has no
  ///  marker. What keeps them safe is that none of them reads "no data" as
  ///  an answer: every one THROWS, named block or not.
  it("publicClientChainReader: every read throws (never no owner, a zero balance, no approval or no rental)", async () => {
    const reader = publicClientChainReader(client());
    const someone = getAddress("0x00000000000000000000000000000000000000aa");
    const erc1155 = tokenRef(1, BOUND, "42", "erc1155");
    for (const result of [null, "0x"]) {
      everyCall = { result };
      for (const blockNumber of [undefined, 105n]) {
        const tag = `${String(result)} at ${String(blockNumber)}`;
        await expect(reader.ownerOf(token, blockNumber), tag).rejects.toThrow();
        await expect(reader.balanceOf!(erc1155, someone, blockNumber), tag).rejects.toThrow();
        await expect(reader.getApproved!(token, blockNumber), tag).rejects.toThrow();
        await expect(reader.isApprovedForAll!(token, someone, someone, blockNumber), tag).rejects.toThrow();
        await expect(reader.userOf!(token, blockNumber), tag).rejects.toThrow();
        await expect(reader.checkDelegateForERC721!({ registry: DELEGATE_REGISTRY_V2, to: someone, from: someone, token, rights: `0x${"00".repeat(32)}`, ...(blockNumber === undefined ? {} : { blockNumber }) }), tag).rejects.toThrow();
      }
    }
    everyCall = null;
  });

  it("LIMIT (stated in docs/security.md and on ControllerClient since 13:08:17): a stand-in with readContract only reads both as `null`, no controller; a client with `call` throws", async () => {
    for (const result of [null, "0x"]) {
      everyCall = { result };
      expect(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {}), String(result)).toBe(null);
      await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, {}), String(result)).rejects.toThrow(/did not run/);
    }
    everyCall = null;
  });
});

describe("review 5: a provider's own limit under a code other than -32005 that quotes a revert wording", () => {
  /// At 13:02 CHANGELOG.md said a revert was taken from "the revert code 3,
  ///  or a message that begins with 'execution reverted'"; the code looked
  ///  for three wordings anywhere, under every code but 3 and -32005. The
  ///  CHANGELOG states the rule and this limit since 13:08:17.
  it("LIMIT (stated): under code 429 or -32007 the forwarder reads a revert; under -32005 it is no answer", async () => {
    for (const code of [429, -32007]) {
      ownerOf = { error: { code, message: "request limit reached (the last answer was: execution reverted)" } };
      expect(await staticCallNoLookup(client(), BOUND, ownerOfCall), String(code)).toEqual({ reverted: true });
    }
    ownerOf = { error: { code: -32005, message: "request limit reached (the last answer was: execution reverted)" } };
    await expect(staticCallNoLookup(client(), BOUND, ownerOfCall)).rejects.toThrow();
    ownerOf = { data: "0x" };
  });
});

describe("review 5: erc6551Controller through a client with readContract only, at a block the node has not reached", () => {
  /// At 13:02 docs/security.md stated the marker and the lag protection with
  ///  no exception for this route. Since 13:08:17 it says a hand-written
  ///  client with readContract only "gets neither the marker nor the lag
  ///  protection", and so does the comment on ControllerClient.
  const controller = newSigner();

  it("control: at the node's own state the controller is read, and a client with `call` THROWS at the unreached block", async () => {
    ownerOf = { data: pad(controller.address) };
    nodeHead = 100n;
    expect(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {})).toBe(controller.address);
    expect(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, { blockNumber: 100n })).toBe(controller.address);
    for (const result of ["0x", null]) {
      unreached = { result };
      await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, { blockNumber: 105n })).rejects.toThrow(/did not run/);
    }
  });

  it("LIMIT (stated): the stand-in reads `null` (an account with no controller) from a node that answers \"0x\" or null for a block it has not reached", async () => {
    ownerOf = { data: pad(controller.address) };
    nodeHead = 100n;
    for (const result of ["0x", null]) {
      unreached = { result };
      // The truth is `controller.address`; the node never ran the call.
      expect(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, { blockNumber: 105n }), String(result)).toBe(null);
    }
  });

  it("LIMIT (stated): through the issuer, the holder's own repeat claim then rotates their pass and stores `no controller`, with no change of control", async () => {
    class HeadChain extends FakeChain {
      head = 100n;
      async blockNumber(): Promise<bigint> {
        return this.head;
      }
    }
    ownerOf = { data: pad(controller.address) };
    nodeHead = 100n;
    unreached = { result: "0x" };
    // The account's ERC-1271 check: whoever controls it.
    const verifier: SignatureVerifier = {
      async verify({ message, signature }) {
        return isAddressEqual(await recoverMessageAddress({ message, signature }), controller.address);
      },
    };
    const holder: Address = ACCOUNT;
    const chain = new HeadChain();
    const h = buildHarness({ chain, verifier, contractAccounts: { readController: erc6551Controller(standIn(), { chainId: 1 }) } });
    chain.setOwner(TOKEN_ID, holder);
    const claim = async () => {
      const { message } = (await (await h.get(`/wallet-pass/${TOKEN_ID}/challenge?address=${holder}`)).json()) as { message: string };
      return h.get(`/wallet-pass/${TOKEN_ID}`, proof({ message, signature: await controller.signMessage({ message }) }));
    };

    expect((await claim()).status).toBe(200);
    const first = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    expect(first.controller).toBe(controller.address);

    // Another node names head 105. The controller read at 105 lands on the
    // node that is still at 100 and answers "0x" instead of refusing.
    chain.head = 105n;
    const res = await claim();
    const second = (await h.issuer.stores.passes.get(TOKEN_ID))!;
    // Admitted as a claim under a NEW controller ("none"): the pass on the holder's first device is superseded.
    expect(res.status).toBe(200);
    expect(second.serial).not.toBe(first.serial);
    expect(second.controller).toBe(null);
  });
});

describe("review 5: what viem wraps in UnknownRpcError (staticCall.ts 13:17:40), through a `custom` transport", () => {
  /// viem's own transports wrap a throw that is not a JSON-RPC error in an
  ///  HttpRequestError or a WebSocketRequestError, which carry no numeric
  ///  code. A `custom` transport (an EIP-1193 provider object) hands on
  ///  whatever the provider threw, and viem wraps THAT in UnknownRpcError
  ///  (code -1) unless its `code` is one viem knows. The new rule refuses the
  ///  wrapper. The walk down the causes then reaches what was wrapped, and
  ///  that is tested like any object with a numeric `code`.
  const ACCOUNT_CALL = "0x1626ba7e" as Hex;
  const throwing = (make: typeof createPublicClient, transport: typeof custom, thrown: unknown) =>
    make({
      transport: transport(
        {
          request: async ({ method }: { method: string }) => {
            if (method === "eth_call") throw thrown;
            return "0x1";
          },
        } as never,
        { retryCount: 0 },
      ),
    });
  const outcome = async (c: unknown) => {
    try {
      return JSON.stringify(await staticCallNoLookup(c as never, ACCOUNT, ACCOUNT_CALL));
    } catch {
      return "THROWS";
    }
  };
  const REVERT = JSON.stringify({ reverted: true });
  const rows: [string, () => unknown, string][] = [
    // The lead's case: free text in a throw that is no JSON-RPC error.
    ["a plain Error that quotes the wording", () => new Error("upstream said: execution reverted"), "THROWS"],
    ["an object with code -1 that says the phrase", () => ({ code: -1, message: "execution reverted" }), "THROWS"],
    // A real revert from an EIP-1193 provider is still seen (viem wraps code 3 in UnknownRpcError too).
    ["a JSON-RPC error object, code 3 with data", () => ({ code: 3, message: "execution reverted", data: "0xdeadbeef" }), JSON.stringify({ reverted: true, revertData: "0xdeadbeef" })],
    ["a JSON-RPC error object, -32000 with the phrase", () => ({ code: -32000, message: "execution reverted" }), REVERT],
    // CONSEQUENCE of the new rule, consistent with "free text is never believed": a provider adapter whose revert error has a string code is no answer now.
    ["an ethers style revert error (string code)", () => Object.assign(new Error('execution reverted (action="call", data="0x", reason=null)'), { code: "CALL_EXCEPTION", data: "0x" }), "THROWS"],
    // LIMIT (stated: a provider's own words under another code).
    ["an HTTP status as the code, with text that quotes the wording", () => Object.assign(new Error("Request failed with status 503: last upstream answer: execution reverted"), { code: 503 }), REVERT],
    // (regression, staticCall.ts 13:27:18) Not a JSON-RPC error at all (the shape of a gRPC status, 3 = INVALID_ARGUMENT), no revert wording, no data.
    // At 13:25 this row asserted a revert, marked BAD, and passed: the number alone was believed.
    ["a gRPC status shaped error, code 3, that is not a revert", () => Object.assign(new Error("3 INVALID_ARGUMENT: block height is in the future"), { code: 3, details: "block height is in the future" }), "THROWS"],
    // The second sign: a code 3 a provider threw is a revert with a wording, or with hex data (Filecoin words a revert without the phrase and sends "0x").
    ["a thrown code 3 with a wording in `details`", () => Object.assign(new Error("3 INVALID_ARGUMENT: simulation failed"), { code: 3, details: "execution reverted" }), REVERT],
    ["a thrown code 3 with no wording and empty hex data", () => ({ code: 3, message: "message execution failed (exit=[33], revert reason=[none])", data: "0x" }), JSON.stringify({ reverted: true, revertData: "0x" })],
  ];

  const grpc = (text: string) => () => Object.assign(new Error(`3 INVALID_ARGUMENT: ${text}`), { code: 3, details: text });

  it("beside viem 2.57.1: the wrapper is refused, and a code 3 beneath it needs a second sign", async () => {
    for (const [what, thrown, expected] of rows) {
      expect(await outcome(throwing(createPublicClient, custom, thrown())), what).toBe(expected);
    }
    // (regression) As a verdict: the holder of a contract account is told "could not check", not "wrong signature".
    await expect(publicClientSignatureVerifier(throwing(createPublicClient, custom, grpc("block height is in the future")()) as never).verify({ address: ACCOUNT, message: "m", signature: `0x${"11".repeat(65)}` })).rejects.toThrow(/could not be taken/);
  });

  it("(regression, chain.ts 13:30:18) on the readContract route a thrown code 3 is not believed on its number alone either: no burn, and no `null` controller", async () => {
    // viem's readContract names any code 3 (and -32603) a ContractFunctionRevertedError and keeps the thrown text as `reason`.
    // "token does not exist" and "invalid token id" are also what an API token failure says.
    // At 13:30 (chain.ts of 13:12:03, `revertEvidence` with its own `e.code === 3`) ownerOf and getApproved answered `null` for both
    // texts (a burn nobody reported), and the stand-in read `null`; asserted so, marked BAD, and passed.
    for (const text of ["token does not exist", "invalid token id", "block height is in the future"]) {
      const reader = publicClientChainReader(throwing(createPublicClient, custom, grpc(text)()) as never);
      await expect(reader.ownerOf(token), text).rejects.toThrow();
      await expect(reader.getApproved!(token), text).rejects.toThrow();
      const viemClient = throwing(createPublicClient, custom, grpc(text)());
      await expect(erc6551Controller({ readContract: (p: never) => viemClient.readContract(p) }, { chainId: 1 })(ACCOUNT, {}), text).rejects.toThrow();
      await expect(erc6551Controller(viemClient as never, { chainId: 1 })(ACCOUNT, {}), text).rejects.toThrow();
    }
    // The same words under a code viem does not name a revert, or with no code, or under -32603: a failed read, as before.
    await expect(publicClientChainReader(throwing(createPublicClient, custom, Object.assign(new Error("invalid token id"), { code: 401 })) as never).ownerOf(token)).rejects.toThrow();
    await expect(publicClientChainReader(throwing(createPublicClient, custom, new Error("invalid token id")) as never).ownerOf(token)).rejects.toThrow();
    await expect(publicClientChainReader(throwing(createPublicClient, custom, { code: -32603, message: "invalid token id" }) as never).ownerOf(token)).rejects.toThrow();
    // A real burn from an EIP-1193 provider is still a burn: by its wording, or by its data.
    expect(await publicClientChainReader(throwing(createPublicClient, custom, { code: 3, message: "execution reverted: ERC721: invalid token ID" }) as never).ownerOf(token)).toBe(null);
    expect(await publicClientChainReader(throwing(createPublicClient, custom, { code: 3, message: "execution reverted", data: NONEXISTENT }) as never).ownerOf(token)).toBe(null);
    // And through viem's own http transport a code 3 is a node's JSON-RPC error: a burn with data and no wording at all is still read.
    ownerOf = { error: { code: 3, message: "message execution failed (exit=[33])", data: NONEXISTENT } };
    expect(await publicClientChainReader(client()).ownerOf(token)).toBe(null);
    ownerOf = { data: "0x" };
  });

  it.skipIf(!hasFloor)("beside viem 2.21.0: the same rows", async () => {
    const floor = (await import(/* @vite-ignore */ pathToFileURL(floorViem).href)) as typeof import("viem");
    for (const [what, thrown, expected] of rows) {
      expect(await outcome(throwing(floor.createPublicClient as never, floor.custom as never, thrown())), what).toBe(expected);
    }
  });
});

describe("review 5: half a byte (signature.ts 13:17:40)", () => {
  /// A client that counts every chain call it is asked for.
  const counting = () => {
    const asked: string[] = [];
    const client = {
      verifyMessage: async () => (asked.push("verifyMessage"), false),
      call: async () => (asked.push("call"), { data: "0x" as Hex }),
      getCode: async () => (asked.push("getCode"), undefined),
      getBlockNumber: async () => (asked.push("getBlockNumber"), 1n),
    };
    return { asked, client };
  };

  it("the guard: an odd number of hex digits that is not the account's own key is refused with no chain call", async () => {
    const { asked, client } = counting();
    const verifier = publicClientSignatureVerifier(client);
    for (const signature of [`0x${"11".repeat(65)}1`, "0x123", `0x${"11".repeat(64)}1`] as Hex[]) {
      expect(await verifier.verify({ address: ACCOUNT, message: "m", signature }), signature.slice(0, 12)).toBe(false);
    }
    expect(asked).toEqual([]);
  });

  it("(regression, signature.ts 13:27:18) r and s followed by ONE hex digit of y parity (129 digits), which viem's recovery takes for the key's signature, is not a signature: refused with no chain call", async () => {
    // At 13:25 this asserted `true` twice (signedByOwnKey, and verify before its guard), marked NOTE, and passed.
    const holder = newSigner();
    const message = "half a byte";
    const full = await holder.signMessage({ message });
    const yParity = Number.parseInt(full.slice(130), 16) === 27 ? 0 : 1;
    const odd = `${full.slice(0, 130)}${yParity}` as Hex;
    expect((odd.length - 2) % 2).toBe(1);
    // viem itself recovers the holder from it.
    expect(await recoverMessageAddress({ message, signature: odd })).toBe(holder.address);
    expect(await signedByOwnKey(holder.address, message, odd)).toBe(false);
    const { asked, client } = counting();
    expect(await publicClientSignatureVerifier(client).verify({ address: holder.address, message, signature: odd })).toBe(false);
    expect(asked).toEqual([]);
    // The whole signature is still the key's, bare and in one ERC-6492 wrapper.
    expect(await signedByOwnKey(holder.address, message, full)).toBe(true);
    const wrapped = concatHex([encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "bytes" }], [ACCOUNT, "0x", full]), `0x${"6492".repeat(16)}`]);
    expect(await signedByOwnKey(holder.address, message, wrapped)).toBe(true);
  });

  it.skipIf(!hasFloor)("viem 2.21.0 recovers the holder from those 129 digits too", async () => {
    const floor = (await import(/* @vite-ignore */ pathToFileURL(floorViem).href)) as typeof import("viem");
    const holder = newSigner();
    const message = "half a byte";
    const full = await holder.signMessage({ message });
    const yParity = Number.parseInt(full.slice(130), 16) === 27 ? 0 : 1;
    expect(await floor.recoverMessageAddress({ message, signature: `${full.slice(0, 130)}${yParity}` as Hex })).toBe(holder.address);
  });
});
