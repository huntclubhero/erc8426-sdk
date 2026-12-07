import { describe, expect, it } from "vitest";
import { executionReverted, findCause, isNonexistentTokenRevert, isRevert } from "@erc8426/issuer";

/// An application often holds two copies of viem (a peer dependency resolved
///  twice). The client it hands the issuer then throws errors built by the
///  OTHER copy, and for those `error instanceof BaseError` is false in the
///  issuer's copy. Errors are therefore told by name down the chain of
///  causes. These stand-ins are plain objects with the names and fields
///  viem's errors carry, and no class of this process's viem at all: exactly
///  what an error of another copy looks like from here.
function foreign(name: string, fields: Record<string, unknown> = {}, cause?: unknown): Error {
  const e = new Error(name);
  e.name = name;
  Object.assign(e, fields, cause === undefined ? {} : { cause });
  return e;
}

describe("errors of another copy of viem", () => {
  // The shapes below are viem's: CallExecutionError, caused by
  // ExecutionRevertedError, caused by RpcRequestError (which carries the
  // node's code and, in `details`, its message), caused by the node's own
  // error object.
  const rpc = (code: number, message: string, data?: string) =>
    foreign("RpcRequestError", { code, details: message, ...(data === undefined ? {} : { data }) }, { code, message, ...(data === undefined ? {} : { data }) });

  it("a reverted call is a revert: the node's error says so by code 3, or by a message that begins with the phrase", () => {
    const nonexistent = "0x7e2732890000000000000000000000000000000000000000000000000000000000000001";
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, rpc(3, "execution reverted", nonexistent))))).toBe(true);
    // geth, a revert with no data: code -32000 and the bare phrase.
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, rpc(-32000, "execution reverted"))))).toBe(true);
    expect(executionReverted(foreign("CallExecutionError", {}, rpc(-32000, "execution reverted: Pausable: paused")))).toBe(true);
    // Hardhat and Ganache wording.
    expect(executionReverted(foreign("CallExecutionError", {}, rpc(-32603, "VM Exception while processing transaction: reverted with reason string 'no'")))).toBe(true);
    // Real nodes that word it their own way (probed 2026-12): Kaia, Hedera, Rootstock.
    expect(executionReverted(foreign("CallExecutionError", {}, rpc(-32000, "evm: execution reverted")))).toBe(true);
    expect(executionReverted(foreign("CallExecutionError", {}, rpc(-32000, "[Request ID: 0f1b2c3d-0000-4000-8000-000000000000] execution reverted: no", "0x")))).toBe(true);
    expect(executionReverted(foreign("CallExecutionError", {}, rpc(-32015, "VM Exception while processing transaction: transaction reverted", "0xdeadbeef")))).toBe(true);
    // viem 2.21.0 keeps the JSON-RPC error object itself, as JSON, in an HTTP error's details.
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("HttpRequestError", { status: 500, details: JSON.stringify({ code: 3, message: "execution reverted", data: "0x" }) })))).toBe(true);
    // A node that answers a revert with HTTP 500 and the JSON-RPC error in the response body.
    const http500 = foreign("HttpRequestError", { status: 500, details: JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted", data: "0x" } }) });
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, http500)))).toBe(true);
  });

  it("viem's NAME for a revert is not taken at its word: a provider that only QUOTES the phrase has not answered", () => {
    // viem names any error whose text contains "execution reverted" an
    // ExecutionRevertedError; for an HTTP error that text is the body.
    const page = foreign("HttpRequestError", { status: 503, details: "<html>Service unavailable. Upstream said: execution reverted</html>" });
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, page)))).toBe(false);
    // A "not served" code (-32005, limit exceeded) is never a revert, whatever it quotes.
    const limited = rpc(-32005, "rate limit exceeded while handling a request that ended in: execution reverted");
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, limited)))).toBe(false);
    // An HTTP error whose text is not a JSON-RPC error object, even valid JSON.
    const jsonPage = foreign("HttpRequestError", { status: 502, details: JSON.stringify({ message: "upstream: execution reverted" }) });
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, jsonPage)))).toBe(false);
    // viem's own wrapper for a throw that was not a JSON-RPC error: code -1, and a message that quotes the cause.
    const unknown = foreign("UnknownRpcError", { code: -1, details: "socket closed while reading: execution reverted", message: "An unknown RPC error occurred. Details: socket closed while reading: execution reverted" }, new Error("socket closed while reading: execution reverted"));
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError", {}, unknown)))).toBe(false);
    // The name with nothing behind it.
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("ExecutionRevertedError")))).toBe(false);
    // An internal error with a trace id, or with hex that is not a revert's.
    expect(executionReverted(foreign("CallExecutionError", {}, rpc(-32603, "Internal error", "0xdeadbeef")))).toBe(false);
    // An HTTP error whose body is a JSON-RPC error that is not a revert.
    const http429 = foreign("HttpRequestError", { status: 429, details: JSON.stringify({ error: { code: -32005, message: "too many requests" } }) });
    expect(executionReverted(foreign("CallExecutionError", {}, http429))).toBe(false);
  });

  it("a transport failure is not a revert", () => {
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("HttpRequestError", { status: 502 })))).toBe(false);
    expect(executionReverted(foreign("CallExecutionError", {}, foreign("TimeoutError")))).toBe(false);
    expect(executionReverted(new TypeError("fetch failed"))).toBe(false);
    expect(executionReverted(null)).toBe(false);
    expect(executionReverted("execution reverted")).toBe(false);
  });

  it("readContract's revert is seen, and a nonexistent token is told from any other revert", () => {
    const gone = foreign("ContractFunctionExecutionError", {}, foreign("ContractFunctionRevertedError", { data: { errorName: "ERC721NonexistentToken" } }));
    const paused = foreign("ContractFunctionExecutionError", {}, foreign("ContractFunctionRevertedError", { data: { errorName: "EnforcedPause" } }));
    expect(isRevert(gone)).toBe(true);
    expect(isNonexistentTokenRevert(gone)).toBe(true);
    expect(isRevert(paused)).toBe(true);
    expect(isNonexistentTokenRevert(paused)).toBe(false);
    expect(isRevert(foreign("ContractFunctionExecutionError", {}, foreign("HttpRequestError")))).toBe(false);
  });

  it("findCause stops on a cycle of causes and on a chain that never ends", () => {
    const a = foreign("A");
    const b = foreign("B", {}, a);
    Object.assign(a, { cause: b });
    expect(findCause(a, (e) => e.name === "Nope")).toBeNull();
    expect(findCause(a, (e) => e.name === "B")).toBe(b);
  });
});
