import { decodeFunctionResult, encodeFunctionData, getAddress, isAddressEqual, zeroAddress, type Abi, type Address, type Hex } from "viem";

import { isNonexistentRevertData, isNonexistentTokenRevert, isRevert, type ReadContractClient } from "./chain.js";
import { executionReverted, findCause, staticCallNoLookup, type CallClient } from "./staticCall.js";

/// Contract accounts whose CONTROLLER can change while the account goes on
///  holding the token.
///
///  Check (2) reads who holds the token. For an externally owned account
///  that is also who controls it: the key is the account. A contract account
///  is different. An ERC-6551 token bound account is controlled by whoever
///  owns one token of another collection, and that token can be sold; a
///  multi-owner account can swap its owners. The account's address does not
///  change, the pass-bearing token does not move, no `Transfer` is emitted,
///  and `ownerOf` reads the same before and after. The signed path follows
///  the change by itself, since the account's ERC-1271 check stops accepting
///  the previous controller. A capability URL does not: it stands in for
///  the signature, and the fresh read behind it still finds the same account
///  entitled. So the previous controller keeps the action links and the
///  download URLs of a pass that now belongs to someone else, and the new
///  controller's claim, coming from the account the pass is already issued
///  to, is not a first claim and rotates nothing.
///
///  Both options below are off by default: an issuer whose holders are all
///  externally owned accounts needs neither.

/// Who controls `account` right now: an address, or null when the account
///  has no controller other than itself (an externally owned account, or a
///  contract the reader does not know how to ask). THROWS when no answer
///  could be obtained: like every chain read, a failure is never a verdict.
///  `blockNumber`, when given, takes the read at that block (the issuer
///  passes the block a claim was admitted at, and the head a loss is tested
///  at). A reader of your own SHOULD honour it: the issuer's protection
///  against a node that lags (a controller read from before the pass was
///  issued must not take the pass away) holds only for reads taken at the
///  block it names. A reader that ignores it reads at its own tag, and one
///  stale answer then retires the current controller's pass.
///  A reader that also knows who the owners of the account are (or of the
///  contract at the top that controls it) answers an `AccountControl`.
///  `claim` is set on the read a proven claim is admitted under, so a reader
///  that has more to ask once than it wants to ask on every tap can ask it
///  there. It is not set where another request finds a new owner and the
///  list is stored again.
export type ControllerReader = (account: Address, at: { blockNumber?: bigint; claim?: boolean }) => Promise<Address | null | AccountControl>;

/// Who controls an account, where that is more than one address.
export interface AccountControl {
  /// As a plain answer: the controller's address, or null when the account
  ///  has none other than itself (a Safe that holds the token directly).
  controller: Address | null;
  /// The owners of the account, or of its controller, and how many of them
  ///  have to sign. Absent when it is no account with owners.
  owners?: AccountOwners;
  /// False when the reader knows that control can change in a way it will not
  ///  see. Every claim by such an account rotates its pass, as for one whose
  ///  controller reads null.
  followed?: false;
}
export interface AccountOwners {
  list: readonly Address[];
  threshold: number;
}

/// Whether somebody who may have been served under `stored` could no longer
///  claim: an owner is gone, or more signatures are asked for than then. An
///  owner who was ADDED takes nothing from anybody. Who of the owners holds
///  a card is not known, so every one of them counts.
export function ownersLost(stored: AccountOwners, fresh: AccountOwners | undefined): boolean {
  if (!fresh || fresh.threshold > stored.threshold) return true;
  const now = new Set(fresh.list.map((o) => o.toLowerCase()));
  return stored.list.some((o) => !now.has(o.toLowerCase()));
}

export interface ContractAccountsConfig {
  /// Read the controller of an account. When set, the issuer stores the
  ///  controller beside the URLs it issues, and reads it again on every
  ///  claim, every capability action, every pass download and every pass
  ///  update. A controller that differs from the stored one is a loss of
  ///  entitlement for that account's pass: its links and acquisition URLs
  ///  are retired and its installed pass is superseded, exactly as for an
  ///  observed transfer, and the next claim is a first claim. Costs the
  ///  reader's reads on every request (with `erc6551Controller`: three for
  ///  a token bound account, one for an externally owned account).
  ///
  ///  Where the reader also names owners (`contractAccountController` does,
  ///  for a Safe), they are stored as well, and an owner who is gone, or a
  ///  threshold that was raised, ends the pass the same way. The card then
  ///  says that its links were reset, since the token did not move. An owner
  ///  who was added ends nothing.
  ///
  ///  A pass issued before the option was set holds no read of control, and
  ///  nothing is compared with nothing: its links and its file go on
  ///  working, and no pass update or holdings check takes it. Its account's
  ///  next claim is where the read begins to be held; where the account
  ///  turns out to have a controller, that claim is served as a first claim,
  ///  once, since nothing says who controlled it when its URLs were issued.
  ///  (Through 0.8.1 such a pass was refused on its next use and retired.)
  ///
  ///  A read that cannot be placed after the one held retires nothing: the
  ///  reader names no head (`blockTag` "safe" or "finalized", a ChainReader
  ///  with no `blockNumber`), or the pass holds no block. A link or a
  ///  download that finds a change there is refused `control_changed` on
  ///  every use, and the account's next claim acts on it.
  readController?: ControllerReader;
  /// Gated configuration only. When true, a verified acquire proof from a
  ///  contract account the pass is ALREADY issued to rotates that pass: new
  ///  serial, new links, new acquisition URLs, and the old serial pushed as
  ///  superseded ("reset"). Whoever controls the account now proves it by
  ///  signing, and whatever an earlier controller held stops resolving.
  ///
  ///  This is the blunt option. It needs no way to read the controller, so
  ///  it covers every kind of contract account. With `readController` set
  ///  it also applies, by itself, to every contract account whose controller
  ///  that reader answers null for (one it does not know how to ask): a
  ///  contract account is never taken for an account with no controller. It costs the holder: every
  ///  time the same owner resolves the manifest again (a second device, an
  ///  app that opens the pass), the passes on their other devices are
  ///  superseded and must be added again. And it closes the gap only when
  ///  the new controller claims; until then the previous controller's URLs
  ///  keep working. Prefer `readController` where the controller can be read.
  rotateOnReclaim?: boolean;
  /// Whether `account` is a contract account, for `rotateOnReclaim`.
  ///  Default: an account whose proof was NOT signed by its own key. That
  ///  needs no chain read and is exact: an externally owned account, with or
  ///  without an EIP-7702 delegation, signs with its key, and nothing else
  ///  can (an account with no code yet included, which reading the code
  ///  would take for a plain account). Pass this only to narrow it. Throws
  ///  when its read fails.
  isContractAccount?: (account: Address) => Promise<boolean>;
  /// Accept an ERC-6492 signature from an account that has no code yet.
  ///  Default FALSE once `readController` or `rotateOnReclaim` is set (and
  ///  the issuer builds its own verifier from `publicClient`): see
  ///  `SignatureVerifierOptions.counterfactual`. An account then has to be
  ///  deployed before it can claim. Set true only where every holder that is
  ///  a contract account is an ordinary smart account.
  ///  Ignored when you pass your own `verifier`.
  counterfactual?: boolean;
}

/// The part of a viem PublicClient the default `isContractAccount` uses.
export interface GetCodeClient {
  getCode?(parameters: any): Promise<Hex | undefined>;
  getBytecode?(parameters: any): Promise<Hex | undefined>;
}

/// EIP-7702: the code of a delegated EOA is exactly 0xef0100 followed by the
///  20 byte address it delegates to.
const DELEGATION_PREFIX = "0xef0100";
const DELEGATION_HEX_LENGTH = 2 + 2 * 23;

/// True for code that makes an account a contract account in the sense that
///  matters here: something other than a key decides who controls it.
export function isContractAccountCode(code: Hex | undefined | null): boolean {
  if (!code || code === "0x") return false;
  if (code.length === DELEGATION_HEX_LENGTH && code.toLowerCase().startsWith(DELEGATION_PREFIX)) return false;
  return true;
}

/// The default `isContractAccount`: one `eth_getCode`, never cached.
export function publicClientIsContractAccount(client: GetCodeClient): ((account: Address) => Promise<boolean>) | undefined {
  const read = typeof client.getCode === "function" ? client.getCode.bind(client) : typeof client.getBytecode === "function" ? client.getBytecode.bind(client) : undefined;
  if (!read) return undefined;
  return async (account) => isContractAccountCode(await read({ address: account }));
}

/// ERC-6551 `IERC6551Account.token()`, and `ownerOf` of the token it names.
export const erc6551AccountAbi = [
  {
    type: "function",
    name: "token",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "chainId", type: "uint256" },
      { name: "tokenContract", type: "address" },
      { name: "tokenId", type: "uint256" },
    ],
  },
] as const;

const ownerOfAbi = [
  { type: "function", name: "ownerOf", stateMutability: "view", inputs: [{ name: "tokenId", type: "uint256" }], outputs: [{ name: "", type: "address" }] },
  { type: "error", name: "ERC721NonexistentToken", inputs: [{ name: "tokenId", type: "uint256" }] },
] as const;

/// Errors that mean the chain ANSWERED and the answer is "this is not such
///  an account": the call returned no data (an externally owned account, or
///  a contract with no such function and a silent fallback) or data that is
///  not the three words `token()` returns. A revert is an answer too (see
///  `isRevert`). Anything else (a transport failure, a node error) is not.
const NOT_AN_ANSWER_SHAPE = new Set([
  "ContractFunctionZeroDataError",
  "AbiDecodingZeroDataError",
  "AbiDecodingDataSizeTooSmallError",
  "PositionOutOfBoundsError",
  "InvalidAddressError",
]);

function answeredNotBound(error: unknown): boolean {
  if (isRevert(error)) return true;
  // A node that answers a revert with no data under another code (geth:
  // -32000 "execution reverted", which is what a contract with no token()
  // function gives) is not named a revert by viem's readContract, and it is
  // one all the same: the chain answered.
  if (executionReverted(error)) return true;
  return findCause(error, (e) => typeof e.name === "string" && NOT_AN_ANSWER_SHAPE.has(e.name)) !== null;
}

/// The client `erc6551Controller` reads through: a viem PublicClient. With
///  `call` (every viem client has it) the reads never follow an ERC-3668
///  off-chain lookup, and every answer carries the marker that proves the
///  call ran (see staticCall.ts). A stand-in with `readContract` only is
///  asked through that, and gets NEITHER: it must itself not follow a
///  lookup (`ccipRead: false`), and a node that answers `null` or `0x` for a
///  block it has not reached reads there as "not a token bound account", so
///  as no controller, which the issuer acts on (the pass is rotated or
///  retired). Give the reader a client with `call`.
export type ControllerClient = ReadContractClient & { call?: CallClient["call"] };

export interface Erc6551ControllerOptions {
  /// The chain `client` reads. Default: `client.chain.id`, which a viem
  ///  PublicClient created with a chain has. REQUIRED otherwise: an account
  ///  bound to a token on another chain must not be answered by reading that
  ///  token's contract address on this one.
  chainId?: number;
  /// Clients for other chains, by chain id, for accounts bound to a token
  ///  that lives elsewhere. Without one for the chain an account names, the
  ///  read throws (the pass's requests answer 503 until one is configured):
  ///  an account whose controller cannot be read is not waved through.
  otherChains?: Record<number, ControllerClient>;
  /// How many token bound accounts to follow, counted from the account
  ///  itself (an account bound to a token that is itself held by a token
  ///  bound account, and so on up). Default 4. In a longer row the reader
  ///  stops there: it answers the holder of the last token it followed as
  ///  the controller, with `followed: false`, since it did not ask what
  ///  controls that one. The account is served; a change of control up to
  ///  the bound is found on every request, and one above it is not, so each
  ///  claim by the account after its first is a first claim and resets its
  ///  pass. (Through 0.8.1 the read threw there, and every request for such
  ///  an account answered 503.) Changing this value can change the controller
  ///  that is held for an account nested deeper than the smaller of the two
  ///  values: such a pass is then reset once.
  maxDepth?: number;
  /// The block tag for reads that are not at a named block. Default
  ///  "latest". Set it to the issuer's own `blockTag` when that is "safe" or
  ///  "finalized": the issuer cannot pass its tag to a reader it was handed,
  ///  and a controller read at `latest` beside an entitlement read at
  ///  `finalized` would be two different states.
  blockTag?: "latest" | "safe" | "finalized";
}

/// A `readController` for ERC-6551 token bound accounts.
///
///  It asks the account for `token()` (chain id, token contract, token id)
///  and reads `ownerOf` of that token: its owner controls the account. When
///  that owner is itself a token bound account the walk continues, so the
///  answer is the account at the top: the one whose change of hands changes
///  who can act. An account that does not answer `token()` (an externally
///  owned account, any other contract) has no controller this reader knows:
///  null. A bound token that no longer exists has no owner, so nobody
///  controls the account: null as well, which differs from whoever was
///  stored and so retires the pass.
///
///  The holder at the top is read in turn where it lists its owners (the
///  token the account is bound to sits in a Safe). The standard: "Where the
///  holder of that token is itself a token-bound account or an account that
///  lists its owners, the Pass Issuer SHOULD read who controls that holder
///  in turn, to a depth it bounds." The answer then carries the owners and
///  their threshold beside the holder's address (an `AccountControl`), so an
///  owner who leaves that Safe, or a threshold that is raised, ends the pass,
///  as with `contractAccountController`. Through 0.8.1 only the address was
///  answered, and it does not change when an owner leaves. Where the holder
///  is not read, the answer says so (`followed: false`) and every claim by
///  the account after its first is a first claim: a list of more than
///  `MAX_OWNERS_FOLLOWED` owners, and, found at a claim, an owner that is
///  itself a Safe or a token bound account.
///
///  It still follows token bound accounts only. An account that is bound to
///  nothing is not asked for owners, also where it is a Safe that holds the
///  token directly: its controller reads null, and it gets the blunt
///  treatment (`rotateOnReclaim`). `contractAccountController` follows those.
///
///  Four reads for a token bound account owned by a plain account
///  (`token()` on the account, `ownerOf` on the bound token, `token()` on
///  that owner to learn it is not itself such an account, and `getOwners()`
///  on it to learn it lists none), five where that owner is a Safe, one for
///  an externally owned account. A claim asks each owner of such a Safe as
///  well, two reads for a plain one.
///
///  Reads on ANOTHER chain (`otherChains`) are never at a named block: a
///  block of the home chain names nothing there. The issuer's test that a
///  node which lags cannot take a pass away covers the home chain only. A
///  node of the other chain that is behind the sale of the bound token
///  answers with the previous owner, and that one answer retires the new
///  controller's pass (they claim again). Point `otherChains` at nodes you
///  trust to be at the head.
///
///  It does NOT know other kinds of contract account (a multi-owner account
///  whose owners are swapped, a module that takes control): pass your own
///  `readController` for those, or use `rotateOnReclaim`.
export function erc6551Controller(
  client: ControllerClient & { chain?: { id?: number } | undefined },
  options: Erc6551ControllerOptions = {},
): (account: Address, at: { blockNumber?: bigint; claim?: boolean }) => Promise<Address | null | AccountControl> {
  const walk = accountWalk(client, options, "erc6551Controller");
  return async (account, at) => {
    const { controller, top, bounded } = await walk.up(account, at);
    // A row longer than `maxDepth`: not read past the bound (see `maxDepth`).
    if (bounded) return { controller, followed: false };
    // Bound to nothing, or to a token that no longer exists: as before.
    if (controller === null || top === null) return controller;
    // The holder of the bound token, read in turn.
    const owners = await walk.ownersOf(top.account, top.chain, at);
    // A plain account is answered by its address, as it always was.
    if (!owners) return controller;
    // Not read: see `contractAccountController`, which has the same bounds.
    if (owners.list.length > MAX_OWNERS_FOLLOWED) return { controller, followed: false };
    if (at.claim) {
      const behind = await Promise.all(owners.list.map(async (o) => (await walk.ownersOf(o, top.chain, at)) ?? walk.boundTo(o, top.chain, at)));
      if (behind.some((inner) => inner !== null)) return { controller, owners, followed: false };
    }
    return { controller, owners };
  };
}

/// The most owners `contractAccountController` follows a list of. An account
///  that lists more is rotated on every claim, as one it cannot ask.
export const MAX_OWNERS_FOLLOWED = 32;

/// `getOwners()` and `getThreshold()` of a Safe.
export const safeOwnersAbi = [
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "address[]" }] },
  { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint256" }] },
] as const;

/// A `readController` for token bound accounts AND Safes, and for a token
///  bound account that a Safe controls.
///
///  As `erc6551Controller`, and then the account at the top is asked for its
///  owners and its threshold. So a pass ends when the bound token is sold,
///  when an owner leaves the Safe, and when the Safe asks for more signatures
///  than it did; and the same people claiming again, on any number of phones,
///  reset nothing. It needs no signature of theirs and follows an owner who
///  was shown the card by another and never signed.
///
///  The pass is the account's, so one owner who leaves costs the others a
///  claim: their cards are superseded with hers, and say so.
///
///  The people behind an owner that is itself a Safe or a token bound account
///  change with no change of the list. So each claim by a Safe with such an
///  owner rotates its pass.
///
///  The same for a list of more than 32 owners. An owner that is a contract
///  account of another kind (a passkey signer, say) is taken for a person.
///
///  It does NOT see what can make a Safe sign and is not in its list of
///  owners: a module that was enabled (it can have the Safe approve a claim
///  on chain and be disabled again), or a fallback handler that was replaced
///  and put back. Nor accounts of other
///  kinds (a passkey wallet, a session key): for those the answer is null,
///  and `rotateOnReclaim` is what there is.
///
///  Reads: two for an externally owned account, three for a Safe, four for a
///  token bound account owned by a plain account. A claim by a Safe asks each
///  of its owners as well, two reads for a plain one.
export function contractAccountController(client: ControllerClient & { chain?: { id?: number } | undefined }, options: Erc6551ControllerOptions = {}): (account: Address, at: { blockNumber?: bigint; claim?: boolean }) => Promise<AccountControl> {
  const walk = accountWalk(client, options, "contractAccountController");
  return async (account, at) => {
    const { controller, top, bounded } = await walk.up(account, at);
    // A row longer than `maxDepth`: not read past the bound (see `maxDepth`).
    if (bounded) return { controller, followed: false };
    const owners = top && (await walk.ownersOf(top.account, top.chain, at));
    // An owner that has owners itself, or is bound to a token, changes hands
    // behind its address, which the list does not show. Such a Safe is
    // followed by its list as far as that goes, and every claim of it rotates
    // the pass as well, as for any account this reader cannot ask.
    // Past a bound the list is not followed at all: a contract can list any
    // number of addresses, and each one costs reads on a claim.
    if (owners && owners.list.length > MAX_OWNERS_FOLLOWED) return { controller, followed: false };
    if (owners && at.claim) {
      const behind = await Promise.all(owners.list.map(async (o) => (await walk.ownersOf(o, top!.chain, at)) ?? walk.boundTo(o, top!.chain, at)));
      if (behind.some((inner) => inner !== null)) return { controller, owners, followed: false };
    }
    return { controller, ...(owners ? { owners } : {}) };
  };
}

interface AccountWalk {
  /// The controller at the top, and the account the walk ended at (the
  ///  controller, or the account itself when it is bound to nothing). No top
  ///  where the token an account is bound to does not exist.
  ///  `bounded`: the walk stopped at `maxDepth` with the controller it had
  ///  reached, and did not ask what controls that one.
  up(account: Address, at: { blockNumber?: bigint }): Promise<{ controller: Address | null; top: { account: Address; chain: number } | null; bounded?: true }>;
  ownersOf(account: Address, chain: number, at: { blockNumber?: bigint }): Promise<AccountOwners | null>;
  /// The token `account` is bound to, or null.
  boundTo(account: Address, chain: number, at: { blockNumber?: bigint }): Promise<object | null>;
}

function accountWalk(client: ControllerClient & { chain?: { id?: number } | undefined }, options: Erc6551ControllerOptions, name: string): AccountWalk {
  const home = options.chainId ?? client.chain?.id;
  if (typeof home !== "number") {
    throw new Error(`${name} needs the chain id the client reads: pass { chainId } or a client created with a chain`);
  }
  const maxDepth = options.maxDepth ?? 4;
  // A bound that is not a count would follow nothing and answer every
  // account as one it did not read: refused here, where it is set.
  if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
    throw new Error(`${name}: maxDepth must be a whole number, 0 or more (got ${String(options.maxDepth)})`);
  }
  const tag = options.blockTag === undefined ? {} : { blockTag: options.blockTag };

  // Every contract read here is of an address the issuer did not choose
  // (the holder's account, then whatever contract that account names). With
  // a client that has `call`, the reads are made so that an ERC-3668
  // OffchainLookup revert is never followed and no URL such a contract names
  // is fetched (see staticCall.ts). A hand-written client with only
  // `readContract` is asked through it: give that client `ccipRead: false`.
  type Answer = { kind: "data"; data: Hex } | { kind: "none" } | { kind: "reverted"; revertData?: Hex };
  async function read(reader: ControllerClient, address: Address, abi: Abi, functionName: string, args: readonly unknown[], at: object): Promise<Answer | { kind: "decoded"; value: unknown }> {
    if (typeof reader.call === "function") {
      const data = encodeFunctionData({ abi, functionName, args } as Parameters<typeof encodeFunctionData>[0]);
      const result = await staticCallNoLookup(reader as CallClient, address, data, at);
      if (result.reverted) return result.revertData === undefined ? { kind: "reverted" } : { kind: "reverted", revertData: result.revertData };
      if (result.data === undefined || result.data === "0x") return { kind: "none" };
      return { kind: "data", data: result.data };
    }
    return { kind: "decoded", value: await reader.readContract({ address, abi, functionName, args, ...at }) };
  }

  async function boundToken(reader: ControllerClient, account: Address, at: object): Promise<{ chainId: number; contract: Address; tokenId: bigint } | null> {
    let result: unknown;
    try {
      const answer = await read(reader, account, erc6551AccountAbi, "token", [], at);
      if (answer.kind === "reverted" || answer.kind === "none") return null;
      if (answer.kind === "data") {
        // Exactly the three words `token()` returns, or it is not such an account.
        try {
          result = decodeFunctionResult({ abi: erc6551AccountAbi, functionName: "token", data: answer.data });
        } catch {
          return null;
        }
      } else result = answer.value;
    } catch (error) {
      if (answeredNotBound(error)) return null;
      throw error;
    }
    if (!Array.isArray(result) || result.length !== 3) return null;
    const [chainId, contract, tokenId] = result as [bigint, Address, bigint];
    if (typeof chainId !== "bigint" || typeof tokenId !== "bigint" || typeof contract !== "string") return null;
    if (isAddressEqual(contract, zeroAddress)) return null;
    if (chainId > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return { chainId: Number(chainId), contract: getAddress(contract), tokenId };
  }

  /// The owner of the bound token: an address, null when the token does not
  ///  exist, and a throw for anything else (a paused contract, a failed read).
  async function ownerOfBound(reader: ControllerClient, contract: Address, tokenId: bigint, at: object): Promise<Address | null> {
    let owner: unknown;
    try {
      const answer = await read(reader, contract, ownerOfAbi, "ownerOf", [tokenId], at);
      if (answer.kind === "reverted") {
        if (isNonexistentRevertData(answer.revertData)) return null;
        throw new Error(`ownerOf(${tokenId}) on ${contract} reverted`);
      }
      if (answer.kind === "none") throw new Error(`ownerOf(${tokenId}) on ${contract} returned nothing: no such contract on this chain`);
      owner = answer.kind === "data" ? decodeFunctionResult({ abi: ownerOfAbi, functionName: "ownerOf", data: answer.data }) : answer.value;
    } catch (error) {
      // The bound token does not exist (burned): nobody controls the account.
      if (isNonexistentTokenRevert(error)) return null;
      throw error;
    }
    if (typeof owner !== "string") throw new Error(`unexpected ownerOf result: ${String(owner)}`);
    return isAddressEqual(owner as Address, zeroAddress) ? null : getAddress(owner);
  }

  /// One view call of a Safe: its value, or null when the account answered
  ///  and the answer is not one a Safe gives. Throws when nobody answered.
  async function ask(reader: ControllerClient, account: Address, functionName: "getOwners" | "getThreshold", at: object): Promise<unknown> {
    try {
      const answer = await read(reader, account, safeOwnersAbi, functionName, [], at);
      if (answer.kind === "decoded") return answer.value;
      if (answer.kind !== "data") return null;
      try {
        return decodeFunctionResult({ abi: safeOwnersAbi, functionName, data: answer.data });
      } catch {
        return null;
      }
    } catch (error) {
      if (answeredNotBound(error)) return null;
      throw error;
    }
  }
  async function ownersOf(account: Address, onChain: number, { blockNumber }: { blockNumber?: bigint }): Promise<AccountOwners | null> {
    const reader = onChain === home ? client : options.otherChains?.[onChain];
    if (!reader) throw new Error(`${name} has no client for chain ${onChain}`);
    const at = onChain === home && blockNumber !== undefined ? { blockNumber } : tag;
    const list = await ask(reader, account, "getOwners", at);
    if (!Array.isArray(list) || list.length === 0 || !list.every((o): o is Address => typeof o === "string" && o.length === 42)) return null;
    const threshold = await ask(reader, account, "getThreshold", at);
    if (typeof threshold !== "bigint" || threshold < 1n || threshold > BigInt(list.length)) return null;
    return { list: list.map((o) => getAddress(o)), threshold: Number(threshold) };
  }

  const up: AccountWalk["up"] = async (account, { blockNumber }) => {
    let current = account;
    let currentChain = home;
    let controller: Address | null = null;
    for (let depth = 0; depth <= maxDepth; depth++) {
      const reader = currentChain === home ? client : options.otherChains?.[currentChain];
      if (!reader) throw new Error(`${name} has no client for chain ${currentChain}`);
      // A named block belongs to the home chain only.
      const at = currentChain === home && blockNumber !== undefined ? { blockNumber } : tag;
      const bound = await boundToken(reader, current, at);
      if (!bound) return { controller, top: { account: current, chain: currentChain } };
      const parentReader = bound.chainId === home ? client : options.otherChains?.[bound.chainId];
      if (!parentReader) {
        throw new Error(`account ${current} is bound to a token on chain ${bound.chainId}, and ${name} has no client for it (otherChains)`);
      }
      const parentAt = bound.chainId === home && blockNumber !== undefined ? { blockNumber } : tag;
      const owner = await ownerOfBound(parentReader, bound.contract, bound.tokenId, parentAt);
      if (owner === null) return { controller: null, top: null };
      controller = owner;
      current = controller;
      currentChain = bound.chainId;
    }
    // The bound: `controller` holds the token of the last account followed,
    // and whether it is itself a token bound account was not asked. The
    // standard has the issuer read "to a depth it bounds", and where it does
    // not read on, "the point on a controller that is not read applies".
    return { controller, top: null, bounded: true };
  };
  const boundTo: AccountWalk["boundTo"] = (account, onChain, { blockNumber }) =>
    boundToken(onChain === home ? client : options.otherChains![onChain]!, account, onChain === home && blockNumber !== undefined ? { blockNumber } : tag);
  return { up, ownersOf, boundTo };
}

/// Whether a stored controller and a freshly read one are the same. A
///  record with no stored controller (`undefined`: issued before
///  `readController` was set) matches only an account that has none now.
export function sameController(stored: Address | null | undefined, fresh: Address | null): boolean {
  if (stored === undefined || stored === null) return fresh === null;
  return fresh !== null && isAddressEqual(stored, fresh);
}
