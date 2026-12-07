import { concatHex, type Address, type Hex } from "viem";

/// A read of a contract the ISSUER DID NOT CHOOSE: the account a requester
///  claims, or a contract such an account names.
///
///  viem's `call` (and `readContract`, which goes through it) follows
///  ERC-3668 "CCIP read" by default: when a call that has a `to` reverts with
///  `OffchainLookup(sender, urls, callData, callback, extraData)`, viem
///  fetches the URLs the CONTRACT named, from the machine it runs on, and
///  calls back with the result. For a contract the issuer chose that is a
///  feature. For an address a stranger typed into a request it is server side
///  request forgery: the stranger's contract names an internal URL, the
///  issuer's server fetches it, and the answer leaks through the status of
///  the response.
///
///  viem only does this for a call with a `to`. So the read is made with
///  none: a deployless `eth_call` whose init code does one STATICCALL to the
///  target with the calldata that follows it, and returns (or reverts with)
///  exactly what the target returned. An `OffchainLookup` revert then comes
///  back as what it is for this purpose: a revert. This call fetches
///  nothing, whatever the client's own `ccipRead` setting. (A caller that
///  also hands the same address to viem by another route is not covered by
///  it: see the verifier.)
///
///  An answer must also PROVE that the call ran. Some nodes, asked for a
///  block they have not reached, do not refuse: they answer `null` or `0x`
///  (seen live on public RPCs, 2026-12). "The target returned nothing" and
///  "this node never ran the call" would then look the same, and the second
///  would be read as a verdict: a signature refused, an account taken for
///  one with no controller. So on success the init code returns a fixed
///  32 byte marker FOLLOWED by what the target returned. An answer without
///  the marker is no answer. (A node that answers from another block's state
///  whatever block is named cannot be told by any single call.)
///
///  The init code (91 bytes), with `target ++ calldata` appended:
///    PUSH1 5b CODESIZE SUB DUP1 PUSH1 5b PUSH1 00 CODECOPY   ; mem = args
///    PUSH1 00 PUSH1 00 PUSH1 14 DUP4 SUB PUSH1 14            ; ret 0,0; in 20..
///    PUSH1 00 MLOAD PUSH1 60 SHR GAS STATICCALL              ; target = first 20 bytes
///    PUSH1 29 JUMPI                                          ; success: jump
///    RETURNDATASIZE PUSH1 00 PUSH1 00 RETURNDATACOPY
///    RETURNDATASIZE PUSH1 00 REVERT                          ; revert data, unchanged
///    JUMPDEST PUSH32 <marker> PUSH1 00 MSTORE
///    RETURNDATASIZE PUSH1 00 PUSH1 20 RETURNDATACOPY
///    RETURNDATASIZE PUSH1 20 ADD PUSH1 00 RETURN             ; marker ++ return data
export const FORWARD_STATICCALL: Hex =
  "0x605b380380605b6000396000600060148303601460005160601c5afa6029573d600060003e3d6000fd5b7f01657263383432362073746174696343616c6c4e6f4c6f6f6b75702072616e006000523d600060203e3d6020016000f3";

/// What a successful forwarded call returns first: 0x01, the ASCII of
///  "erc8426 staticCallNoLookup ran", and a zero byte. It does not begin with
///  0xEF, so the node never refuses the answer as contract code (EIP-3541).
export const STATICCALL_RAN_MARKER: Hex = "0x01657263383432362073746174696343616c6c4e6f4c6f6f6b75702072616e00";

/// The part of a viem client this needs.
export interface CallClient {
  call(parameters: any): Promise<{ data?: Hex | undefined }>;
}

/// The first error in `error`'s chain of causes that `test` accepts, or
///  null. Errors are told by NAME and shape, never by `instanceof`: an
///  application often holds two copies of viem (a peer dependency resolved
///  twice), the client handed to the issuer then throws errors of the other
///  copy, and `instanceof BaseError` is false for every one of them. Told
///  that way, a revert would read as "no answer" and a contract account that
///  said no would be answered 503 for ever.
export function findCause(error: unknown, test: (e: { name?: unknown; [key: string]: unknown }) => boolean): { name?: unknown; [key: string]: unknown } | null {
  let current: unknown = error;
  for (let depth = 0; depth < 16 && current !== null && typeof current === "object"; depth++) {
    const e = current as { name?: unknown; cause?: unknown; [key: string]: unknown };
    if (test(e)) return e;
    current = e.cause;
  }
  return null;
}

/// What nodes say when execution reverted. Probed on 40 public networks
///  (2026-12): most answer JSON-RPC code 3; geth and several others answer
///  -32000 "execution reverted" for a revert with no data; Kaia says
///  "evm: execution reverted"; Hedera puts a request id in front; Frontier
///  chains (Moonbeam, Astar), Hardhat and Ganache say "VM Exception while
///  processing transaction: revert ..." under -32603; Rootstock says
///  "... transaction reverted" under -32015. So the wording is looked for
///  anywhere in the node's message, not at its start.
const REVERT_PHRASE = /execution reverted|transaction reverted|VM Exception while processing transaction: revert/i;
export function saysRevertPhrase(value: unknown): boolean {
  return typeof value === "string" && REVERT_PHRASE.test(value);
}

/// JSON-RPC codes that say the request was not served at all (EIP-1474
///  -32005 "limit exceeded"). An error under one of them is never a revert,
///  whatever its message quotes.
const NOT_SERVED_CODES = new Set([-32005]);

/// Whether a JSON-RPC error object (or viem's wrapper of one: both carry a
///  numeric `code`) is the node saying that execution reverted: the revert
///  code (3, EIP-1474), or a revert wording in its own message under any
///  code that is not a "not served" code.
///
///  viem's `UnknownRpcError` is NOT a node's error: viem wraps in it any
///  throw that was not a JSON-RPC error, gives it the code -1, and quotes the
///  cause's text in its message. Whatever that text says, the node did not
///  say it.
function rpcErrorSaysReverted(e: { [key: string]: unknown }): boolean {
  if (typeof e.code !== "number") return false;
  if (e.name === "UnknownRpcError" || e.code === -1) return false;
  if (e.code === 3) return true;
  if (NOT_SERVED_CODES.has(e.code)) return false;
  return saysRevertPhrase(e.message) || saysRevertPhrase(e.details);
}

/// Whether a failed `eth_call` is the chain ANSWERING that execution
///  reverted, as opposed to no answer at all (transport, timeout, quota, a
///  node error). viem wraps both in the same `CallExecutionError`, so the
///  cause is what tells them apart.
///
///  viem's own name for it (ExecutionRevertedError) is NOT taken at its
///  word: viem gives that name to any error whose text CONTAINS "execution
///  reverted", and for an HTTP error that text is the response body, so a
///  gateway's 503 page that merely quotes the phrase would read as a revert,
///  and a holder would be told 401 for an outage. What counts is a JSON-RPC
///  error OBJECT from the node: one in the chain of causes, or the one an
///  HTTP error response carried (some nodes answer a revert with HTTP 500
///  and the JSON-RPC error inside). Free text is never believed.
export function executionReverted(error: unknown): boolean {
  if (findCause(error, (e) => e.name === "RawContractError") !== null) return true;
  // Under viem's UnknownRpcError lies what a provider THREW, not a JSON-RPC
  // error viem received (a `custom` transport over an EIP-1193 provider).
  // Such an object's number alone is not believed: a gRPC status 3
  // ("INVALID_ARGUMENT") is no revert. A code 3 there needs a second sign
  // on the same object: a revert wording, or hex revert data.
  const thrownByProvider = findCause(error, (e) => e.name === "UnknownRpcError") !== null;
  const says = (e: { [key: string]: unknown }): boolean => {
    if (!rpcErrorSaysReverted(e)) return false;
    if (!thrownByProvider || e.code !== 3) return true;
    const isHexString = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v);
    return (
      saysRevertPhrase(e.message) ||
      saysRevertPhrase(e.details) ||
      isHexString(e.data) ||
      isHexString((e.data as { data?: unknown } | undefined)?.data)
    );
  };
  if (findCause(error, says) !== null) return true;
  // An HTTP error response that carried a JSON-RPC error object (some nodes
  // answer a revert with HTTP 500 and the error inside).
  const inHttp = rpcErrorInHttpError(error);
  return inHttp !== null && rpcErrorSaysReverted(inHttp);
}

/// `revertData`: what the target reverted with, when the node passed it on.
export type StaticCallResult = { reverted: true; revertData?: Hex } | { reverted: false; data: Hex | undefined };

/// The JSON-RPC error object an HTTP error response carried, if any. What
///  viem keeps of the response differs by version: `details` is the response
///  text in some and the JSON-RPC error object itself, as JSON, in others
///  (2.21.0). Either way only an OBJECT counts, found as the parsed value or
///  under its `error` member. `body` is the request, never the answer.
function rpcErrorInHttpError(error: unknown): { [key: string]: unknown } | null {
  const http = findCause(error, (e) => e.name === "HttpRequestError");
  if (!http || typeof http.details !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(http.details);
  } catch {
    return null;
  }
  for (const candidate of [parsed, (parsed as { error?: unknown } | null)?.error]) {
    if (candidate !== null && typeof candidate === "object" && typeof (candidate as { code?: unknown }).code === "number") {
      return candidate as { [key: string]: unknown };
    }
  }
  return null;
}

/// The data a revert carried, when the node passed it on: a hex `data`
///  member somewhere down the chain of causes (one level of nesting allowed:
///  some nodes answer `data: { data: "0x..." }`), or on the JSON-RPC error an
///  HTTP error response carried. Meaningful only once `executionReverted`
///  has said the error is a revert.
export function revertDataOf(error: unknown): Hex | undefined {
  const isHexString = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]*$/.test(v);
  const holder = findCause(error, (e) => isHexString(e.data));
  if (holder) return holder.data as Hex;
  const nested = findCause(error, (e) => isHexString((e.data as { data?: unknown } | undefined)?.data));
  if (nested) return (nested.data as { data: Hex }).data;
  const inHttp = rpcErrorInHttpError(error);
  if (inHttp) {
    if (isHexString(inHttp.data)) return inHttp.data;
    const inner = (inHttp.data as { data?: unknown } | undefined)?.data;
    if (isHexString(inner)) return inner;
  }
  return undefined;
}

/// STATICCALL `target` with `data`, never following an off-chain lookup.
///  `reverted` when the chain answered with a revert; otherwise `data` is
///  what the target returned ("0x" for nothing: no code at the address, or
///  code that answered nothing). THROWS when the call got no answer: what
///  viem threw, or an error saying the node answered without running the
///  call (no marker in front of the result).
export async function staticCallNoLookup(client: CallClient, target: Address, data: Hex, at: { blockNumber?: bigint; blockTag?: string } = {}): Promise<StaticCallResult> {
  let answer: unknown;
  try {
    answer = (await client.call({ data: concatHex([FORWARD_STATICCALL, target, data]), ...at })).data;
  } catch (error) {
    if (executionReverted(error)) {
      const revertData = revertDataOf(error);
      return revertData === undefined ? { reverted: true } : { reverted: true, revertData };
    }
    throw error;
  }
  const marker = STATICCALL_RAN_MARKER.toLowerCase();
  if (typeof answer !== "string" || !answer.toLowerCase().startsWith(marker)) {
    throw new Error(
      `the node answered a call it did not run (${answer === undefined ? "no data" : JSON.stringify(typeof answer === "string" ? answer.slice(0, 20) : answer)} where the forwarder's marker was expected): no answer`,
    );
  }
  return { reverted: false, data: `0x${answer.slice(marker.length)}` as Hex };
}
