import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, encodeErrorResult, getAddress, http, type Hex } from "viem";
import { tokenRef } from "@erc8426/core";
import { VerifierUnavailable, erc6551Controller, executionReverted, findCause, isNonexistentTokenRevert, isRevert, publicClientChainReader, publicClientSignatureVerifier, staticCallNoLookup } from "@erc8426/issuer";
import { revertEvidence } from "../src/chain.js";

/// Review round 4 (reviewer 4): chain errors told by NAME (`findCause` in
///  staticCall.ts, as of 11:20:34 on 2026-12-07), attacked through a real
///  viem client over a real HTTP JSON-RPC server that answers `eth_call`
///  with whatever error the test sets. Nothing is mocked inside viem.
///
///  Three tests here were marked BAD at one time or another and passed
///  while asserting behaviour the report called wrong (low); each is now
///  marked (regression) with the time of the fix (chain.ts 11:57:37 and
///  12:09:09, controller.ts 12:09:09, staticCall.ts 12:28:54 and 12:34:00).
///  Nothing here is marked BAD now.

const ACCOUNT = getAddress("0x00000000000000000000000000000000000c0de5");
const COLLECTION = getAddress("0x00000000000000000000000000000000000c0de6");
const NONEXISTENT = "0x7e273289000000000000000000000000000000000000000000000000000000000000002a" as Hex;

let server: Server;
let url: string;
/// What the node answers every eth_call with.
let answer: { status?: number; raw?: { contentType: string; text: string }; body: (id: number) => unknown } = { body: (id) => ({ jsonrpc: "2.0", id, result: "0x" }) };
/// A body that is not JSON-RPC at all (a gateway's own page).
const rawAnswer = (status: number, contentType: string, text: string) => {
  answer = { status, raw: { contentType, text }, body: () => null };
};
const rpcError = (error: Record<string, unknown>, status?: number) => {
  answer = { ...(status === undefined ? {} : { status }), body: (id) => ({ jsonrpc: "2.0", id, error }) };
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const { id, method } = JSON.parse(text) as { id: number; method: string };
      res.setHeader("content-type", "application/json");
      if (method === "eth_call") {
        res.statusCode = answer.status ?? 200;
        if (answer.raw) {
          res.setHeader("content-type", answer.raw.contentType);
          res.end(answer.raw.text);
          return;
        }
        res.end(JSON.stringify(answer.body(id)));
      } else res.end(JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const client = () => createPublicClient({ transport: http(url, { retryCount: 0 }) });
const message = "review 4";
const anySignature = `0x${"11".repeat(65)}` as Hex;

async function threw(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error("did not throw");
}

describe("review 4: a node failure is not read as a revert through a viem client (the route every issuer with a publicClient takes)", () => {
  const failures: [string, Record<string, unknown>, number?][] = [
    ["the provider's internal error", { code: -32603, message: "Internal error" }],
    ["a rate limit", { code: -32005, message: "rate limit exceeded", data: { see: "https://example.invalid/limits" } }],
    ["a block the node has not reached", { code: -32000, message: "header not found" }],
    ["out of gas at the top level", { code: -32000, message: "out of gas" }],
    ["an execution timeout", { code: -32000, message: "execution aborted (timeout = 5s)" }],
    // Hex `data` on an error that is NOT a revert: never picked up as revert data.
    ["a failure that carries hex data shaped like ERC721NonexistentToken", { code: -32000, message: "header not found", data: NONEXISTENT }],
    ["HTTP 429 with a rate limit body", { code: 429, message: "Too Many Requests" }, 429],
  ];
  for (const [what, error, status] of failures) {
    it(`${what}: thrown by staticCallNoLookup, VerifierUnavailable from the verifier, a throw from erc6551Controller`, async () => {
      rpcError(error, status);
      const thrown = await threw(() => staticCallNoLookup(client(), ACCOUNT, "0x1626ba7e"));
      expect(executionReverted(thrown)).toBe(false);
      await expect(publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message, signature: anySignature })).rejects.toBeInstanceOf(VerifierUnavailable);
      await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, {})).rejects.toThrow();
    });
  }

  it("a revert is a revert in each shape nodes use, and its data is found: code 3; -32000 with the phrase; -32603 with the phrase; data nested one level", async () => {
    rpcError({ code: 3, message: "execution reverted", data: NONEXISTENT });
    expect(await staticCallNoLookup(client(), ACCOUNT, "0x")).toEqual({ reverted: true, revertData: NONEXISTENT });
    rpcError({ code: -32000, message: "execution reverted" });
    expect(await staticCallNoLookup(client(), ACCOUNT, "0x")).toEqual({ reverted: true });
    rpcError({ code: -32603, message: "execution reverted: nope", data: "0xdeadbeef" });
    expect(await staticCallNoLookup(client(), ACCOUNT, "0x")).toEqual({ reverted: true, revertData: "0xdeadbeef" });
    rpcError({ code: 3, message: "execution reverted", data: { message: "reverted", data: "0xdeadbeef" } });
    expect(await staticCallNoLookup(client(), ACCOUNT, "0x")).toEqual({ reverted: true, revertData: "0xdeadbeef" });
    expect(await publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message, signature: anySignature })).toBe(false);
  });

  it("a node that reports the revert with a non 200 status (HTTP 500 with the JSON-RPC error in the body): still a revert, and viem still hands its data on", async () => {
    rpcError({ code: 3, message: "execution reverted", data: NONEXISTENT }, 500);
    expect(await staticCallNoLookup(client(), ACCOUNT, "0x")).toEqual({ reverted: true, revertData: NONEXISTENT });
  });
});

describe("review 4: the readContract route (publicClientChainReader always; erc6551Controller for a client with no `call`)", () => {
  /// viem's readContract names ANY error of code -32603 a
  ///  ContractFunctionRevertedError (utils/errors/getContractError.ts:
  ///  `[EXECUTION_REVERTED_ERROR_CODE, InternalRpcError.code].includes(code)`).
  ///  Until 11:57:37 chain.ts `revertOf` went by that name alone, and
  ///  controller.ts `answeredNotBound` took every such error for "the chain
  ///  answered: not a token bound account": at 11:56:03 the first test below
  ///  asserted `null` for the stand-in, marked BAD, and passed. `revertOf`
  ///  now also wants evidence of a revert (`revertEvidence`).
  const standIn = () => {
    const viemClient = client();
    return { readContract: (p: never) => viemClient.readContract(p) };
  };
  const token = tokenRef(1, COLLECTION, "42", "erc721");
  const reason = (text: string) => encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "message", type: "string" }] }], errorName: "Error", args: [text] });

  it("(regression) the provider's internal error (-32603, no revert anywhere) is a throw, for the stand-in as through `call`, and for the chain reader", async () => {
    for (const text of ["Internal error", "upstream request timeout"]) {
      rpcError({ code: -32603, message: text });
      await expect(erc6551Controller(client(), { chainId: 1 })(ACCOUNT, {})).rejects.toThrow();
      await expect(erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {})).rejects.toThrow();
      await expect(publicClientChainReader(client()).ownerOf(token)).rejects.toThrow();
    }
    rpcError({ code: -32000, message: "header not found" });
    await expect(erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {})).rejects.toThrow();
  });

  it("a real revert is still an answer on this route in every shape that carries evidence: the stand-in reads `null` for token()", async () => {
    const shapes: Record<string, unknown>[] = [
      { code: 3, message: "execution reverted", data: "0x" }, // anvil, reth: an empty revert
      { code: 3, message: "execution reverted" },
      { code: 3, message: "execution reverted", data: "0xdeadbeef" },
      { code: -32603, message: "execution reverted: no such function" },
      { code: -32603, message: "Error: VM Exception while processing transaction: reverted", data: { message: "reverted", data: "0xdeadbeef" } },
    ];
    for (const shape of shapes) {
      rpcError(shape);
      expect(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {}), JSON.stringify(shape)).toBe(null);
    }
  });

  it("a burned token still reads as no owner through the chain reader: OpenZeppelin 5's error, OpenZeppelin 4's reason as data, and the reason in the message alone; any other revert is a failed read", async () => {
    rpcError({ code: 3, message: "execution reverted", data: NONEXISTENT });
    expect(await publicClientChainReader(client()).ownerOf(token)).toBe(null);
    rpcError({ code: 3, message: "execution reverted: ERC721: invalid token ID", data: reason("ERC721: invalid token ID") });
    expect(await publicClientChainReader(client()).ownerOf(token)).toBe(null);
    rpcError({ code: 3, message: "execution reverted: ERC721: invalid token ID" });
    expect(await publicClientChainReader(client()).ownerOf(token)).toBe(null);
    rpcError({ code: 3, message: "execution reverted: Pausable: paused", data: reason("Pausable: paused") });
    await expect(publicClientChainReader(client()).ownerOf(token)).rejects.toThrow();
  });

  it("(regression, controller.ts 12:09:09) the stand-in sees the revert a geth node reports for EMPTY revert data (-32000 \"execution reverted\", no data), which is what a contract with no token() function answers", async () => {
    // At 12:04:34 the stand-in threw here (viem's readContract does not name this one a revert), marked BAD.
    rpcError({ code: -32000, message: "execution reverted" });
    expect(await erc6551Controller(client(), { chainId: 1 })(ACCOUNT, {})).toBe(null);
    expect(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {})).toBe(null);
  });

  /// The four reverts the lead named, on the readContract route, beside the
  ///  installed viem (2.57.1). `named` is what 0.6.1 went by (viem's name
  ///  alone). The same table beside viem 2.21.0 is in the report (scratch
  ///  matrix.mjs): there the two -32000 rows with data are NOT seen, at HEAD
  ///  or now, because viem 2.21.0 does not name them.
  it("a real revert is still seen: OpenZeppelin 5's error, the old string, a bare revert, and code -32000 with the phrase", async () => {
    const ownerOf = [{ type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "address" }] }] as const;
    const withError = [...ownerOf, { type: "error", name: "ERC721NonexistentToken", inputs: [{ name: "tokenId", type: "uint256" }] }] as const;
    const row = async (error: Record<string, unknown>) => {
      rpcError(error);
      const thrown = await threw(() => client().readContract({ address: COLLECTION, abi: withError, functionName: "ownerOf", args: [42n] }));
      const plain = await threw(() => client().readContract({ address: COLLECTION, abi: ownerOf, functionName: "ownerOf", args: [42n] }));
      let reader: string;
      try {
        reader = String(await publicClientChainReader(client()).ownerOf(token));
      } catch {
        reader = "THROWS";
      }
      return {
        named: findCause(thrown, (e) => e.name === "ContractFunctionRevertedError") !== null,
        isRevert: isRevert(thrown),
        nonexistent: isNonexistentTokenRevert(thrown),
        nonexistentPlainAbi: isNonexistentTokenRevert(plain),
        reader,
      };
    };
    // (a) a nonexistent token by OpenZeppelin 5's custom error
    expect(await row({ code: 3, message: "execution reverted", data: NONEXISTENT })).toEqual({ named: true, isRevert: true, nonexistent: true, nonexistentPlainAbi: true, reader: "null" });
    // (b) by the old string, as data and in the message alone
    expect(await row({ code: 3, message: "execution reverted: ERC721: invalid token ID", data: reason("ERC721: invalid token ID") })).toEqual({ named: true, isRevert: true, nonexistent: true, nonexistentPlainAbi: true, reader: "null" });
    expect(await row({ code: 3, message: "execution reverted: ERC721: invalid token ID" })).toEqual({ named: true, isRevert: true, nonexistent: true, nonexistentPlainAbi: true, reader: "null" });
    // (c) a bare revert with no data: a revert, and rightly not a burn
    expect(await row({ code: 3, message: "execution reverted" })).toEqual({ named: true, isRevert: true, nonexistent: false, nonexistentPlainAbi: false, reader: "THROWS" });
    expect(await row({ code: 3, message: "execution reverted", data: "0x" })).toEqual({ named: true, isRevert: true, nonexistent: false, nonexistentPlainAbi: false, reader: "THROWS" });
    // (d) code -32000 with the phrase. With data viem names it, and the burn is read.
    expect(await row({ code: -32000, message: "execution reverted", data: NONEXISTENT })).toEqual({ named: true, isRevert: true, nonexistent: true, nonexistentPlainAbi: true, reader: "null" });
    // With no data viem's readContract does not name it (0.6.1 did not see it either). It is a revert all the same, by the node's own JSON-RPC error (round 5: `isRevert` also asks `executionReverted`), and rightly no burn.
    expect(await row({ code: -32000, message: "execution reverted" })).toEqual({ named: false, isRevert: true, nonexistent: false, nonexistentPlainAbi: false, reader: "THROWS" });
    // -32000 with a reason after the phrase is not named by viem either (it wants the bare phrase). Through 0.6.1 a burn reported that way was a failed read; since round 5 the revert data decides, and the burn is read.
    expect(await row({ code: -32000, message: "execution reverted: ERC721: invalid token ID", data: reason("ERC721: invalid token ID") })).toEqual({ named: false, isRevert: true, nonexistent: true, nonexistentPlainAbi: true, reader: "null" });
    // The same wording with data that is NOT a nonexistence error is a revert and no burn.
    expect(await row({ code: -32000, message: "execution reverted: Pausable: paused", data: reason("Pausable: paused") })).toEqual({ named: false, isRevert: true, nonexistent: false, nonexistentPlainAbi: false, reader: "THROWS" });
    // And the failure stays a failure.
    expect(await row({ code: -32603, message: "Internal error" })).toEqual({ named: true, isRevert: false, nonexistent: false, nonexistentPlainAbi: false, reader: "THROWS" });
  });
});

describe("review 4: what a real revert looks like from viem 2.21.0, which the package supports (shapes copied from a run beside 2.21.0, see the report)", () => {
  /// viem 2.21.0 and 2.22.0 build a ContractFunctionRevertedError with no
  ///  `raw` and no cause that leads to the RPC error: own keys are details,
  ///  docsPath, metaMessages, shortMessage, version, name, data, reason,
  ///  signature. chain.ts `revertOf` as of 11:57:37 looked for code 3, `raw`,
  ///  hex `data`, `data.errorName` or the phrase in message or details, and
  ///  found none of them on two of these: at 12:04:34 the second test below
  ///  asserted `false` three times, marked BAD, and passed. Since 12:09:09
  ///  `revertEvidence` also reads `signature` and `reason`.
  const NL = String.fromCharCode(10);
  const text = (...lines: string[]) => lines.join(NL);
  const from2210 = (inner: Record<string, unknown>) => ({
    name: "ContractFunctionExecutionError",
    message: 'The contract function "token" reverted.',
    cause: { name: "ContractFunctionRevertedError", data: undefined, ...inner },
  });
  const undecodable = from2210({
    signature: "0xdeadbeef",
    reason: undefined,
    shortMessage: text('The contract function "token" reverted with the following signature:', "0xdeadbeef"),
    message: text('The contract function "token" reverted with the following signature:', "0xdeadbeef", "", "Version: viem@2.21.0"),
    cause: { name: "AbiErrorSignatureNotFoundError", signature: "0xdeadbeef" },
  });
  const emptyRevert = from2210({
    reason: "execution reverted",
    signature: undefined,
    shortMessage: 'The contract function "token" reverted.',
    message: text('The contract function "token" reverted.', "", "Version: viem@2.21.0"),
  });
  const internalError = from2210({
    reason: "Internal error",
    signature: undefined,
    shortMessage: text('The contract function "token" reverted with the following reason:', "Internal error"),
    message: text('The contract function "token" reverted with the following reason:', "Internal error", "", "Version: viem@2.21.0"),
  });
  const burned = from2210({
    signature: "0x7e273289",
    reason: undefined,
    shortMessage: text('The contract function "ownerOf" reverted with the following signature:', "0x7e273289"),
    message: text('The contract function "ownerOf" reverted with the following signature:', "0x7e273289", "", "Version: viem@2.21.0"),
  });

  it("the provider's internal error is not a revert there either", () => {
    expect(isRevert(internalError)).toBe(false);
    expect(revertEvidence(internalError)).toBe(false);
  });

  it("(regression, chain.ts 12:09:09) a real revert with data the ABI cannot decode, and one with no data, are reverts; a burned token read with an ABI that lacks the error is nonexistent", () => {
    expect(isRevert(undecodable)).toBe(true);
    expect(isRevert(emptyRevert)).toBe(true);
    expect(isNonexistentTokenRevert(burned)).toBe(true);
  });

  it("evidence alone is never enough, and neither is the name: a transport failure that only mentions the phrase in passing is not a revert", () => {
    // No ContractFunctionRevertedError anywhere: not a revert, whatever it says.
    expect(isRevert({ name: "HttpRequestError", message: "execution reverted", details: "execution reverted" })).toBe(false);
    // The name, with a reason that is the provider's own fault.
    expect(isRevert(from2210({ reason: "upstream request timeout" }))).toBe(false);
    expect(isRevert(from2210({ reason: "rate limit exceeded", signature: undefined }))).toBe(false);
    // A selector that is not hex is no evidence.
    expect(isRevert(from2210({ signature: "ownerOf(uint256)" }))).toBe(false);
  });
});

describe("review 4: the widened rules from the other side: provider failures that are NOT reverts", () => {
  const standIn = () => {
    const viemClient = client();
    return { readContract: (p: never) => viemClient.readContract(p) };
  };
  const ownerOf = [{ type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ type: "address" }] }] as const;
  /// What each route makes of one answer of the node: the forwarder
  ///  (`call`), chain.ts `isRevert` on what readContract threw, and
  ///  erc6551Controller through a client with readContract only.
  const row = async () => {
    let call: string;
    try {
      call = (await staticCallNoLookup(client(), ACCOUNT, "0x1626ba7e")).reverted ? "revert" : "data";
    } catch {
      call = "THROWS";
    }
    const thrown = await threw(() => client().readContract({ address: COLLECTION, abi: ownerOf, functionName: "ownerOf", args: [42n] }));
    let controller: string;
    try {
      controller = String(await erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {}));
    } catch {
      controller = "THROWS";
    }
    return { call, isRevert: isRevert(thrown), controller };
  };
  const failure = { call: "THROWS", isRevert: false, controller: "THROWS" };

  it("a rate limit, an internal error with a trace id, an internal error that echoes the REQUEST, and a gateway page are failures on every route", async () => {
    rpcError({ code: -32005, message: "rate limit exceeded, retry in 1s" });
    expect(await row()).toEqual(failure);
    rpcError({ code: -32603, message: "Internal error", data: "trace 4f2a" });
    expect(await row()).toEqual(failure);
    // The whole JSON-RPC request echoed back under `data`: its hex is two levels down, where nothing looks.
    rpcError({ code: -32603, message: "Internal error", data: { method: "eth_call", params: [{ data: "0x6352211e", to: COLLECTION }, "latest"] } });
    expect(await row()).toEqual(failure);
    rawAnswer(502, "text/html", "<html><body><h1>502 Bad Gateway</h1></body></html>");
    expect(await row()).toEqual(failure);
    rawAnswer(429, "text/plain", "Too Many Requests");
    expect(await row()).toEqual(failure);
  });

  it("LIMIT (a provider's own data, never a requester's): an internal error that carries hex `data` is taken for a revert on the readContract route", async () => {
    // Hex data on -32603: evidence by design (some nodes report a revert this way).
    rpcError({ code: -32603, message: "Internal error", data: "0x1234" });
    expect(await row()).toEqual({ call: "THROWS", isRevert: true, controller: "null" });
    // The call object (not the request) echoed under `data`: its calldata is read as revert data.
    rpcError({ code: -32603, message: "Internal error", data: { data: "0x6352211e", to: COLLECTION } });
    expect(await row()).toEqual({ call: "THROWS", isRevert: true, controller: "null" });
  });

  it("(regression, staticCall.ts 12:28:54) a message or a gateway page that only QUOTES the phrase is a failure on every route", async () => {
    // At 12:22:42 the forwarder read both as a revert (viem's name for them, ExecutionRevertedError, was taken at its word) and the stand-in read null.
    rpcError({ code: -32005, message: "too many requests (the last answer was: execution reverted)" });
    expect(await row()).toEqual(failure);
    rawAnswer(503, "text/plain", "upstream connect error. last upstream answer: execution reverted");
    expect(await row()).toEqual(failure);
  });
});

describe("review 4: a revert as real nodes word it (each shape copied from a live public node's answer on 2026-12-07, see the report)", () => {
  const standIn = () => {
    const viemClient = client();
    return { readContract: (p: never) => viemClient.readContract(p) };
  };
  /// The forwarder, the verifier's verdict for a deployed account that
  ///  reverts, and erc6551Controller on both routes for a contract whose
  ///  token() reverts.
  const row = async (error: Record<string, unknown>) => {
    rpcError(error);
    const text = async (run: () => Promise<unknown>, onThrow: (e: unknown) => string) => {
      try {
        return String(await run());
      } catch (e) {
        return onThrow(e);
      }
    };
    return {
      call: await text(async () => ((await staticCallNoLookup(client(), ACCOUNT, "0x1626ba7e")).reverted ? "revert" : "data"), () => "THROWS"),
      verifier: await text(
        () => publicClientSignatureVerifier(client()).verify({ address: ACCOUNT, message, signature: anySignature }),
        (e) => (e instanceof VerifierUnavailable ? "unavailable" : "THROWS"),
      ),
      controller: await text(() => erc6551Controller(client(), { chainId: 1 })(ACCOUNT, {}), () => "THROWS"),
      standIn: await text(() => erc6551Controller(standIn(), { chainId: 1 })(ACCOUNT, {}), () => "THROWS"),
    };
  };
  const answer = { call: "revert", verifier: "false", controller: "null", standIn: "null" };
  const noAnswer = { call: "THROWS", verifier: "unavailable", controller: "THROWS", standIn: "THROWS" };

  it("seen as the chain's answer: geth and most others (code 3), an empty revert under -32000 (geth, Sei, Sonic, Scroll), Frontier (Moonbeam, Astar), Hedera, Filecoin, BNB", async () => {
    expect(await row({ code: 3, message: "execution reverted", data: "0xdeadbeef" })).toEqual(answer);
    expect(await row({ code: -32000, message: "execution reverted" })).toEqual(answer);
    expect(await row({ code: -32603, message: "VM Exception while processing transaction: revert", data: "0x" })).toEqual(answer);
    expect(await row({ code: 3, message: "[Request ID: 74000e07-bbb6-4731-ac09-6639e597e03b] execution reverted: CONTRACT_REVERT_EXECUTED", data: "0x" })).toEqual(answer);
    expect(await row({ code: 3, message: "message execution failed (exit=[33], revert reason=[none], vm error=[message failed with backtrace])", data: "0x" })).toEqual(answer);
    expect(await row({ code: 3, message: "execution reverted: 0x", data: "0x" })).toEqual(answer);
  });

  it("(regression, staticCall.ts 12:34:00) Kaia's empty revert (-32000 \"evm: execution reverted\") and Rootstock's revert (-32015 \"VM Exception while processing transaction: transaction reverted\") are the chain's answer", async () => {
    // At 12:32:29 both were no answer on all four (forwarder THROWS, verifier unavailable, erc6551Controller THROWS on both routes):
    // Kaia marked BAD (the START anchor of 12:28:54 refused it), Rootstock marked LIMIT (viem's own rule never saw it).
    expect(await row({ code: -32000, message: "evm: execution reverted" })).toEqual(answer);
    expect(await row({ code: -32015, message: "VM Exception while processing transaction: transaction reverted", data: "0xdeadbeef" })).toEqual(answer);
  });

  it("the provider's own failures stay failures under the wider wording: an internal error, a missing block, a limit that quotes the phrase", async () => {
    expect(await row({ code: -32603, message: "Internal error" })).toEqual(noAnswer);
    expect(await row({ code: -32000, message: "header not found" })).toEqual(noAnswer);
    expect(await row({ code: -32005, message: "too many requests (the last answer was: execution reverted)" })).toEqual(noAnswer);
  });

  it("LIMIT (a provider's own words, never a requester's): under any code but 3 and -32005, a JSON-RPC error whose message contains the wording anywhere is a revert", async () => {
    expect(await row({ code: -32603, message: "upstream failed after the node said: execution reverted" })).toEqual(answer);
  });
});
