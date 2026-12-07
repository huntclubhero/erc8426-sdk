import { decodeAbiParameters, getAddress, isAddressEqual, zeroAddress, type Address, type ContractFunctionRevertedError, type Hex } from "viem";
import { erc1155Abi, erc4907Abi, erc721Abi, type TokenRef } from "@erc8426/core";

import { executionReverted, findCause, revertDataOf, saysRevertPhrase } from "./staticCall.js";

/// Fresh chain reads for check (2).
///
///  The standard requires "a fresh on-chain read of ownership ... at the time
///  of the request, not at pass issuance and not at URL minting". Keeping the
///  reads behind this interface keeps the authorization logic honest (it can
///  only ever ask for the state now) and lets tests flip the answer between
///  challenge and action.
///
///  The contract every method follows: return an answer (including "no
///  owner") when the chain gave one, and THROW when no answer could be
///  obtained. The issuer turns a throw into 503 read_failed with Retry-After,
///  never into 403, because a failed read says nothing about the account.
export interface ChainReader {
  /// The current owner, or null when the token has none (never minted or
  ///  burned: `ownerOf` reverted or returned the zero address).
  ///  `blockNumber`, here and on every read below, takes the read at that
  ///  block in place of the reader's tag. The issuer passes it for the read
  ///  that admits a claim and for the read that shows a loss, both taken at
  ///  a head the node has just named (see `blockNumber()`); a reader that
  ///  ignores it makes those reads plain reads at its tag.
  ownerOf(token: TokenRef, blockNumber?: bigint): Promise<Address | null>;
  /// ERC-1155 `balanceOf(account, id)` for the id the token names. Zero is
  ///  an answer (the account holds none); a read that could not be taken
  ///  throws. Needed only by the `minimumBalance` policy (working draft of
  ///  the ERC-1155 binding).
  ///  `blockNumber`, when given, takes the read at that block in place of
  ///  the reader's tag (the holdings check for an observed transfer).
  balanceOf?(token: TokenRef, account: Address, blockNumber?: bigint): Promise<bigint>;
  /// The newest block the node has. Optional. With it the issuer dates a
  ///  pass by the block its account was read as entitled at, and acts on a
  ///  loss only when it is read at that block or a later one, so a node that
  ///  lags cannot take a pass away. Under the ERC-1155 binding it also keeps
  ///  a transfer log from an earlier block from being held against a pass
  ///  that was claimed after it. A reader that takes its reads at a tag
  ///  other than `latest` MUST NOT provide it: a head is the newest block,
  ///  and a read at it would bypass the tag (`publicClientChainReader`
  ///  leaves it out for "safe" and "finalized").
  blockNumber?(): Promise<bigint>;
  /// ERC-721 `getApproved(tokenId)`: the account approved for the token, or
  ///  null when there is none (or the token does not exist). Needed only
  ///  with `capability.relayer`.
  getApproved?(token: TokenRef, blockNumber?: bigint): Promise<Address | null>;
  /// `isApprovedForAll(owner, operator)`, ERC-721 and ERC-1155 alike. Needed
  ///  only with `capability.relayer`.
  isApprovedForAll?(token: TokenRef, owner: Address, operator: Address, blockNumber?: bigint): Promise<boolean>;
  /// ERC-4907 rental state. `user` is null when there is no user. Needed only
  ///  by the `rental4907` policy.
  userOf?(token: TokenRef, blockNumber?: bigint): Promise<{ user: Address | null; expires: bigint }>;
  /// delegate.xyz v2 `checkDelegateForERC721`. Needed only by the
  ///  `delegateRegistry` policy.
  checkDelegateForERC721?(input: {
    registry: Address;
    to: Address;
    from: Address;
    token: TokenRef;
    rights: Hex;
    blockNumber?: bigint;
  }): Promise<boolean>;
}

/// Which block the reads are taken against.
///
///  The spec says a Pass Issuer SHOULD take the fresh read at the newest
///  block its node has (the "latest" block tag) and SHOULD NOT take it at
///  "safe" or "finalized": those lag the head by a fixed delay (minutes on
///  L1, longer on rollups) during which a buyer is not yet seen as owner
///  and a seller still is, on every transfer. "latest" is the default and
///  the conforming choice; it is exposed to a reorganization deeper than
///  the action's own confirmation, which the spec's Rationale accepts as
///  the smaller risk. "safe" and "finalized" remain selectable for an
///  issuer that documents why it departs from the spec. Such a reader names
///  no head (`blockNumber` is absent): every read, the one that admits a
///  claim included, is taken at the chosen tag and never at a newer block,
///  and passes are not dated, so a loss is acted on after a second read at
///  the tag and not after a read at a named block.
export type ReadBlockTag = "latest" | "safe" | "finalized";

/// The part of a viem PublicClient the reader uses. Typed structurally so
///  any chain's client type is accepted.
export interface ReadContractClient {
  readContract(parameters: any): Promise<unknown>;
  getBlockNumber?(parameters?: any): Promise<bigint>;
}

/// delegate.xyz v2, deployed at the same address on every supported chain.
export const DELEGATE_REGISTRY_V2 = "0x00000000000000447e69651d841bD8D104Bed493" as const;

/// The one registry function the `delegateRegistry` policy reads.
export const delegateRegistryAbi = [
  {
    type: "function",
    name: "checkDelegateForERC721",
    stateMutability: "view",
    inputs: [
      { name: "to", type: "address" },
      { name: "from", type: "address" },
      { name: "contract", type: "address" },
      { name: "tokenId", type: "uint256" },
      { name: "rights", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

// Told by name down the chain of causes, not by `instanceof`: an application
// that holds two copies of viem hands the issuer a client whose errors are
// the other copy's (see findCause). By `instanceof` no revert would be seen
// at all there, and a burned token would read as a failed read for ever.
//
// The name alone is not enough either. viem names ANY failure with JSON-RPC
// code -32603 ("Internal error", which is what a provider answers for an
// upstream timeout or its own fault) a ContractFunctionRevertedError, exactly
// as it names a real revert. A revert is the chain's answer; an internal
// error is no answer. So the error must also carry evidence that the EVM
// reverted. What that evidence looks like differs across the viem versions
// this package supports: from 2.21.0 a ContractFunctionRevertedError has no
// `raw` and no cause leading back to the RPC error, and what it knows is in
// `signature` (the selector of an error the ABI does not have), `data` (a
// decoded error) and `reason` (the node's own words, "execution reverted"
// for a revert with no data, "Internal error" for the provider's fault).
// Later versions add `raw` and keep the RPC error (code 3) as a cause.
export function revertEvidence(error: unknown): boolean {
  const isHex = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v);
  // `reason` is the node's own message as viem kept it on the revert error.
  const says = saysRevertPhrase;
  return (
    executionReverted(error) ||
    findCause(
      error,
      (e) =>
        // No bare `code === 3` here: `executionReverted` above is what reads
        // a code, on its own terms (a number a provider THREW is not
        // believed alone).
        isHex(e.raw) ||
        isHex(e.signature) ||
        isHex(e.data) ||
        isHex((e.data as { data?: unknown } | undefined)?.data) ||
        typeof (e.data as { errorName?: unknown } | undefined)?.errorName === "string" ||
        says(e.reason),
    ) !== null
  );
}

function revertOf(error: unknown): ContractFunctionRevertedError | null {
  const named = findCause(error, (e) => e.name === "ContractFunctionRevertedError") as ContractFunctionRevertedError | null;
  return named && revertEvidence(error) ? named : null;
}

/// True when the error is a contract revert (the chain answered), as opposed
///  to a transport or node failure (no answer).
export function isRevert(error: unknown): boolean {
  // viem's readContract names a revert only under code 3 (and -32603); a
  // node that answers one under another code is believed on its own
  // JSON-RPC error (see `executionReverted`).
  return revertOf(error) !== null || executionReverted(error);
}

/// The ERC-721 nonexistent-token errors: OpenZeppelin 5 `ERC721NonexistentToken(uint256)`
///  (selector 0x7e273289), and the revert strings of OpenZeppelin 4 and
///  older ("ERC721: invalid token ID", "owner query for nonexistent token").
const NONEXISTENT_SELECTOR = "0x7e273289";
const NONEXISTENT_REASON = /nonexistent token|invalid token id|token does not exist/i;

/// Whether raw revert data says the token does not exist: OpenZeppelin 5
///  `ERC721NonexistentToken(uint256)`, or an `Error(string)` whose reason
///  says so in one of the older wordings.
export function isNonexistentRevertData(data: Hex | undefined): boolean {
  if (!data) return false;
  const lower = data.toLowerCase();
  if (lower.startsWith(NONEXISTENT_SELECTOR)) return true;
  if (!lower.startsWith("0x08c379a0")) return false;
  try {
    const [reason] = decodeAbiParameters([{ type: "string" }], `0x${data.slice(10)}` as Hex);
    return NONEXISTENT_REASON.test(reason);
  } catch {
    return false;
  }
}

/// True only for a revert that says the token does not exist. Any other
///  revert (a paused contract, a proxy mid-upgrade, a custom guard) says
///  nothing about ownership, so it is a failed read, never a burn.
export function isNonexistentTokenRevert(error: unknown): boolean {
  const r = revertOf(error);
  // A revert viem did not name one (a revert a node answers inside an HTTP
  // 500, beside an older viem): decided from the revert data itself.
  if (!r) return executionReverted(error) && isNonexistentRevertData(revertDataOf(error));
  return (
    r.data?.errorName === "ERC721NonexistentToken" ||
    r.signature === NONEXISTENT_SELECTOR ||
    (r.raw !== undefined && r.raw.toLowerCase().startsWith(NONEXISTENT_SELECTOR)) ||
    (typeof r.reason === "string" && NONEXISTENT_REASON.test(r.reason))
  );
}

// ownerOf, userOf and userExpires plus the error that marks nonexistence, so
// viem decodes it by name.
const approvalAbi = [
  { type: "function", name: "getApproved", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  {
    type: "function",
    name: "isApprovedForAll",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "operator", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  { type: "error", name: "ERC721NonexistentToken", inputs: [{ name: "tokenId", type: "uint256" }] },
] as const;

const readAbi = [
  ...erc721Abi,
  ...erc4907Abi,
  { type: "error", name: "ERC721NonexistentToken", inputs: [{ name: "tokenId", type: "uint256" }] },
] as const;

function nonZero(address: unknown): Address | null {
  if (typeof address !== "string") throw new Error(`unexpected read result: ${String(address)}`);
  return isAddressEqual(address as Address, zeroAddress) ? null : getAddress(address);
}

/// Production reader over a viem public client. Every call is a new
///  `eth_call`; nothing is cached, which is the point.
export function publicClientChainReader(client: ReadContractClient, options: { blockTag?: ReadBlockTag } = {}): ChainReader {
  const blockTag = options.blockTag ?? "latest";
  // A read at a named block, or at the reader's tag.
  const at = (blockNumber: bigint | undefined) => (blockNumber === undefined ? { blockTag } : { blockNumber });
  return {
    async ownerOf(token, blockNumber) {
      try {
        const owner = await client.readContract({
          address: token.contract,
          abi: readAbi,
          functionName: "ownerOf",
          args: [BigInt(token.tokenId)],
          ...at(blockNumber),
        });
        return nonZero(owner);
      } catch (error) {
        // ERC-721 ownerOf reverts for a token that does not exist: an answer
        // (no owner), which the issuer may act on destructively (a burn). Any
        // other revert or failure is rethrown so the issuer answers 503, not
        // 403, and never voids a pass on it.
        if (isNonexistentTokenRevert(error)) return null;
        throw error;
      }
    },

    async balanceOf(token, account, blockNumber) {
      // No revert is read as an answer here: ERC-1155 returns zero for an id
      // nobody holds, so any failure is a read that could not be taken.
      const balance = await client.readContract({
        address: token.contract,
        abi: erc1155Abi,
        functionName: "balanceOf",
        args: [account, BigInt(token.tokenId)],
        ...at(blockNumber),
      });
      if (typeof balance !== "bigint") throw new Error(`unexpected read result: ${String(balance)}`);
      return balance;
    },

    async getApproved(token, blockNumber) {
      try {
        const approved = await client.readContract({
          address: token.contract,
          abi: approvalAbi,
          functionName: "getApproved",
          args: [BigInt(token.tokenId)],
          ...at(blockNumber),
        });
        return nonZero(approved);
      } catch (error) {
        // A token that does not exist has nobody approved. Any other
        // failure is a read that could not be taken.
        if (isNonexistentTokenRevert(error)) return null;
        throw error;
      }
    },

    async isApprovedForAll(token, owner, operator, blockNumber) {
      const result = await client.readContract({
        address: token.contract,
        abi: approvalAbi,
        functionName: "isApprovedForAll",
        args: [owner, operator],
        ...at(blockNumber),
      });
      if (typeof result !== "boolean") throw new Error(`unexpected read result: ${String(result)}`);
      return result;
    },

    // Only a reader at `latest` names its head. A head is the newest block,
    // so a read taken at it would bypass a `safe` or `finalized` tag.
    ...(typeof client.getBlockNumber === "function" && blockTag === "latest"
      ? {
          // cacheTime 0: viem otherwise answers from a cached number, and a
          // stale one would date a pass earlier than it was issued.
          blockNumber: () => client.getBlockNumber!({ cacheTime: 0 }),
        }
      : {}),

    async userOf(token, blockNumber) {
      const args = [BigInt(token.tokenId)] as const;
      try {
        const [user, expires] = await Promise.all([
          client.readContract({ address: token.contract, abi: readAbi, functionName: "userOf", args, ...at(blockNumber) }),
          client.readContract({ address: token.contract, abi: readAbi, functionName: "userExpires", args, ...at(blockNumber) }),
        ]);
        return { user: nonZero(user), expires: BigInt(expires as bigint) };
      } catch (error) {
        // A nonexistent token has no user. Any other revert is a failed read:
        // reading it as "no rental" would hand an exclusive rental back to
        // the owner whenever the contract reverts (paused, upgrading).
        if (isNonexistentTokenRevert(error)) return { user: null, expires: 0n };
        throw error;
      }
    },

    async checkDelegateForERC721({ registry, to, from, token, rights, blockNumber }) {
      // A revert here is not an answer about delegation (the registry does
      // not revert for a missing delegation), so every failure is rethrown.
      const result = await client.readContract({
        address: registry,
        abi: delegateRegistryAbi,
        functionName: "checkDelegateForERC721",
        args: [to, from, token.contract, BigInt(token.tokenId), rights],
        ...at(blockNumber),
      });
      return result === true;
    },
  };
}
