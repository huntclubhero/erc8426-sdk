import {
  decodeAbiParameters,
  encodeDeployData,
  encodeFunctionData,
  hashMessage,
  hexToBigInt,
  isAddressEqual,
  isHex,
  recoverMessageAddress,
  type Address,
  type Hex,
} from "viem";

import { ERC6492_VALIDATOR_BYTECODE, erc6492ValidatorAbi } from "./erc6492Validator.js";
import { executionReverted, staticCallNoLookup, type CallClient, type StaticCallResult } from "./staticCall.js";

/// Verifies that `signature` is a valid ERC-191 signature of `message` by
///  `address`. An interface so the deployment chooses how much of the account
///  model it supports; the floor itself does not change.
///
///  Three outcomes, and a verifier must keep them apart:
///   - `true`: the signature is the account's.
///   - `false`, or a throw of anything but `VerifierUnavailable`: it is not
///     (wrong key, wrong length, bad point, a contract that said no or
///     reverted). `authorize` refuses it as `signature_invalid`.
///   - a throw of `VerifierUnavailable`: the check could not be taken (the
///     chain call behind a contract account's validation got no answer).
///     Nothing is known about the signature. `authorize` answers it as
///     `read_failed` (503 with `Retry-After`), never as a verdict.
///
///  `blockNumber`, when given, asks for the check in the state of that
///  block. The floor passes it on every route (a claim, a signed action, a
///  rotate request) for a signature the account's own key did not make: a
///  contract account's answer depends on chain state (who controls it now),
///  so the signature is checked again at a named block (the one a claim is
///  admitted at, or a head the reader names), and a node that lags behind a
///  change of control cannot vouch for the previous controller. A verifier that ignores it makes that second check a plain
///  one at its own tag. A check by key recovery depends on no state.
export interface SignatureVerifier {
  verify(input: { address: Address; message: string; signature: Hex; blockNumber?: bigint }): Promise<boolean>;
}

/// The signature check could not be taken: no verdict on the signature.
export class VerifierUnavailable extends Error {
  constructor(message = "the signature check could not be taken", options?: { cause?: unknown }) {
    super(message, options);
    this.name = "VerifierUnavailable";
  }
}

/// Offline verifier for externally owned accounts: recover and compare. It
///  cannot validate contract accounts, which need a chain call; use it in
///  tests or for EOA-only products.
export function eoaSignatureVerifier(): SignatureVerifier {
  return {
    async verify({ address, message, signature }) {
      const recovered = await recoverMessageAddress({ message, signature });
      return isAddressEqual(recovered, address);
    },
  };
}

/// The part of a viem PublicClient the verifier uses, typed structurally.
///  `call` is what the verifier asks the chain through. A client with no
///  `call` (a hand-written stand-in) is asked through `verifyMessage` as
///  before 0.7, where a call that got no answer reads as `false`.
export interface VerifyMessageClient {
  verifyMessage(parameters: any): Promise<boolean>;
  call?(parameters: any): Promise<{ data?: Hex | undefined }>;
  /// Tells an account with no code from one whose code answered nothing.
  ///  Without it an ERC-6492 signature is never accepted.
  getCode?(parameters: any): Promise<Hex | undefined>;
  /// Names the head, so the reads behind an ERC-6492 check for an account
  ///  with no code are all taken in one state.
  getBlockNumber?(parameters?: any): Promise<bigint>;
  chain?: { verifyHash?: unknown } | undefined;
}

export interface SignatureVerifierOptions {
  /// Accept an ERC-6492 signature from an account that has no code yet (a
  ///  counterfactual account). Default true. (An ERC-8010 signature for an
  ///  account with no code is never accepted, whatever this says.)
  ///
  ///  A call supplied with a signature is never made for an account that
  ///  has code; for an account with no code the ERC-6492 path makes it,
  ///  since that call is what deploys the account. Set false where holders
  ///  can be contract accounts other than ordinary smart accounts; an
  ///  account then has to be deployed before it can prove anything.
  ///  `createIssuer` sets it false by default when `contractAccounts` is
  ///  configured.
  counterfactual?: boolean;
}

/// ERC-8010: a signature followed by `abi.encode(authorization, to, data)`,
///  the length of that suffix in one word, and these 32 bytes. It asks the
///  verifier to apply an EIP-7702 authorization and make the call `to`/`data`
///  before validating.
const ERC8010_MAGIC = "8010801080108010801080108010801080108010801080108010801080108010";
/// ERC-6492: `abi.encode(factory, factoryCalldata, signature)` followed by
///  these 32 bytes.
const ERC6492_MAGIC = "6492649264926492649264926492649264926492649264926492649264926492";
/// How many times the check is tried at the head the verifier named itself.
const PINNED_ATTEMPTS = 3;
const ERC1271_YES = `0x1626ba7e${"0".repeat(56)}`;

const erc1271Abi = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" },
    ],
    outputs: [{ name: "", type: "bytes4" }],
  },
] as const;

/// Whether `signature` is the claimed account's own key's signature of
///  `message`: bare, or inside ONE wrapper (ERC-6492 or ERC-8010). A wallet
///  that always wraps, for an account not yet deployed or delegated, sends
///  the key's own signature with a wrapper around it; the key signed the
///  message all the same, and saying so needs no chain call and runs no call
///  of the wrapper's. Offline, and never throws.
export async function signedByOwnKey(address: Address, message: string, signature: Hex): Promise<boolean> {
  // Half a byte is never a signature (viem's recovery would take r and s
  // followed by a single hex digit of parity).
  if (typeof signature !== "string" || signature.length % 2 !== 0) return false;
  const recovers = async (sig: Hex) => {
    try {
      return isAddressEqual(await recoverMessageAddress({ message, signature: sig }), address);
    } catch {
      return false;
    }
  };
  if (await recovers(signature)) return true;
  if (typeof signature !== "string" || !isHex(signature, { strict: true })) return false;
  const wrapped = unwrap(signature);
  return wrapped !== null && (await recovers(wrapped.inner));
}

/// Whether `signature` ends in the marker of either wrapper, decodable or
///  not.
function wearsWrapper(signature: Hex): boolean {
  const lower = signature.toLowerCase();
  return lower.endsWith(ERC6492_MAGIC) || lower.endsWith(ERC8010_MAGIC);
}

/// The inner signature of a wrapped one (ERC-6492 or ERC-8010), and which
///  wrapper it wore; null when `signature` carries neither (or one that does
///  not decode). One layer only: a wrapper inside a wrapper is left on the
///  inner signature, which the account then refuses.
function unwrap(signature: Hex): { inner: Hex; kind: "erc6492" | "erc8010" } | null {
  const lower = signature.toLowerCase();
  if (lower.endsWith(ERC6492_MAGIC)) {
    try {
      const [, , inner] = decodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "bytes" }], `0x${signature.slice(2, -64)}` as Hex);
      return { inner, kind: "erc6492" };
    } catch {
      return null;
    }
  }
  if (lower.endsWith(ERC8010_MAGIC)) {
    const body = signature.slice(2);
    if (body.length < 128) return null;
    let suffixBytes: bigint;
    try {
      suffixBytes = BigInt(`0x${body.slice(-128, -64)}`);
    } catch {
      return null;
    }
    const cut = BigInt(body.length) - 128n - suffixBytes * 2n;
    if (cut < 0n) return null;
    return { inner: `0x${body.slice(0, Number(cut))}` as Hex, kind: "erc8010" };
  }
  return null;
}

/// Production verifier, for every account type the standard names.
///
///  1. The key. A signature the claimed account's own key produced, bare or
///     inside one wrapper, is accepted by recovery, with no chain call. That covers an externally
///     owned account, and one whose code is an EIP-7702 delegation: such an
///     account still signs with its key, whatever the code it delegates to
///     says about signatures.
///
///  2. A deployed contract account: ERC-1271, asked directly. One `eth_call`
///     of `isValidSignature(hash, signature)` on the account, in the chain's
///     own state, and nothing else. The call is made so that an ERC-3668
///     `OffchainLookup` revert is never followed: the account is an address
///     the requester named, and this call must not be what makes the server
///     fetch a URL of its choosing (see staticCall.ts, and the two routes
///     through viem below). If the signature carries an ERC-6492
///     wrapper, the wrapper is taken off and its call is NEVER made: a
///     call supplied with a signature is not run for an account that has
///     code.
///
///     The same goes for an ERC-8010 wrapper (an EIP-7702 authorization
///     and a call to make before validating): for an account that has code,
///     a delegation included, the wrapper is taken off and the account is
///     asked as it stands.
///
///  3. An account with no code at all: ERC-6492 through the deployless
///     validator, when `counterfactual` allows it (see
///     `SignatureVerifierOptions`). Here the signer's call has to run, since
///     it is what gives the account its code. An ERC-8010 signature for an
///     account with no code is NOT heard: only viem could validate it, and
///     viem would call the account in a way this verifier does not allow.
///     Such an account signs with its own key, or delegates first.
///
///  The calls are made here and not through viem's `verifyMessage`, for two
///  reasons: `verifyMessage` runs the wrapper's call for a deployed account
///  too, and it answers `false` when a call got no answer, and "the node did
///  not answer" must not be told to a holder as "your signature is wrong".
///  A chain that answered no is `false`; a call the chain reverted is
///  `false`; anything else is `VerifierUnavailable`.
///
///  What still goes through `verifyMessage`, with its limitation that no
///  answer reads as invalid: a client with no `call`; and, on a chain whose
///  viem definition verifies in its own way (`chain.verifyHash`), whatever
///  the direct check did not settle. A wrapper (ERC-6492 or ERC-8010) is
///  always taken off first, except an ERC-6492 one for an account with no
///  code when `counterfactual` allows it.
///
///  On those two routes the account is asked by viem, or by the chain's own
///  verifier, and what THEY do with an address a requester named is theirs
///  to decide: viem follows ERC-3668 off-chain lookups for a call with a
///  `to` unless the client was created with `ccipRead: false`. Create the
///  issuer's client that way on such a chain (`createIssuer` warns when it
///  was not).
export function publicClientSignatureVerifier(client: VerifyMessageClient, options: SignatureVerifierOptions = {}): SignatureVerifier {
  const counterfactual = options.counterfactual !== false;
  const at = (blockNumber: bigint | undefined) => (blockNumber === undefined ? {} : { blockNumber });
  const noAnswer = (error: unknown) => new VerifierUnavailable("the signature check could not be taken: the chain call got no answer", { cause: error });
  // The account is an address the REQUESTER named: it is asked without a
  // `to`, so an OffchainLookup revert of its making is a revert and no URL
  // it names is ever fetched (see staticCall.ts).
  async function askAccount(account: Address, data: Hex, blockNumber: bigint | undefined): Promise<StaticCallResult> {
    try {
      return await staticCallNoLookup(client as CallClient, account, data, at(blockNumber));
    } catch (error) {
      throw noAnswer(error);
    }
  }
  // The deployless ERC-6492 validator: no `to` either.
  async function askValidator(data: Hex, blockNumber: bigint | undefined): Promise<StaticCallResult> {
    try {
      return { reverted: false, data: (await client.call!({ data, ...at(blockNumber) })).data };
    } catch (error) {
      if (executionReverted(error)) return { reverted: true };
      throw noAnswer(error);
    }
  }
  // A plain function, not a method: `verify` may be taken off its object.
  async function verify({ address, message, signature, blockNumber }: { address: Address; message: string; signature: Hex; blockNumber?: bigint }): Promise<boolean> {
    {
      // The account's own key, bare or inside one wrapper: no chain call.
      if (await signedByOwnKey(address, message, signature)) return true;
      // Not bytes: nothing to ask the chain about. Half a byte is not bytes
      // either: viem does not refuse an odd number of hex digits, it pads
      // them (0x123 goes out as 0x1230), and the account would be asked
      // about a signature nobody presented.
      if (!isHex(signature, { strict: true }) || signature.length % 2 !== 0) return false;
      const wrapped = unwrap(signature);
      // Through viem only what carries no call of the signer's for an
      // account that has code: a client with no `call` to ask through, and,
      // for a signature with no wrapper, a chain that verifies its own way.
      // A WRAPPED signature (ERC-6492 or ERC-8010: both carry a call to make
      // before the account is asked) never goes there with its wrapper on,
      // on any chain, unless the account has no code at all.
      //
      // That rule is kept HERE, at the one place anything is handed to viem,
      // and not by trusting what was unwrapped: whatever still ends in either
      // wrapper's marker is refused, so a wrapper inside a wrapper, or one
      // this file's decoder rejects and viem's accepts, never gets there.
      // The single exception is named by its caller (`asIs`): an ERC-6492
      // signature for an account with no code, where the call has to run.
      const viaViem = (sig: Hex, asIs = false) => {
        if (!asIs && wearsWrapper(sig)) return false;
        return client.verifyMessage({ address, message, signature: sig, ...at(blockNumber) });
      };
      if (typeof client.call !== "function") {
        // Nothing to tell a deployed account from one with no code: the
        // wrapper is taken off, so its call cannot run.
        return viaViem(wrapped ? wrapped.inner : signature);
      }
      const special = Boolean(client.chain?.verifyHash);
      if (special && !wrapped) return viaViem(signature);
      const hash = hashMessage(message);

      // A deployed account answers for itself, in the chain's own state.
      const direct = await askAccount(
        address,
        encodeFunctionData({ abi: erc1271Abi, functionName: "isValidSignature", args: [hash, wrapped ? wrapped.inner : signature] }),
        blockNumber,
      );
      if (direct.reverted) return special ? viaViem(wrapped ? wrapped.inner : signature) : false;
      if (direct.data !== undefined && direct.data !== "0x") {
        // The answer is a bytes4 in one word: the magic value, then zeros.
        // Exactly that word is a yes (anything after it is ignored, as a
        // Solidity caller ignores it); a word that only begins with the
        // magic value is not a bytes4 a caller would decode, so it is a no.
        if (direct.data.slice(0, 66).toLowerCase() === ERC1271_YES) return true;
        // Code that answered, and not with a yes. On a chain that verifies
        // its own way the account may be of a kind ERC-1271 does not speak
        // for: viem is asked, with the wrapper off so its call cannot run.
        return special ? viaViem(wrapped ? wrapped.inner : signature) : false;
      }

      // No data came back. Either there is no code at the address, or its
      // code answered nothing (a fallback that returns empty). Only a
      // wrapped signature can speak for an account with no code, and only
      // for one: code that is there has had its say, and it was not a yes.
      // An ERC-8010 signature for an account with no code is not heard at
      // all. viem is the only thing that could validate it, and viem reads
      // the account's code again by itself and, if a delegation has landed
      // meanwhile (or another node answers), calls the account with a `to`:
      // the requester's contract could then make this server fetch a URL.
      if (!wrapped || wrapped.kind === "erc8010" || !counterfactual || typeof client.getCode !== "function") return false;
      let code: Hex | undefined;
      try {
        code = await client.getCode({ address, ...at(blockNumber) });
      } catch (error) {
        throw new VerifierUnavailable("the signature check could not be taken: the account's code could not be read", { cause: error });
      }
      // The account has no code as far as this read goes, and the wrapper's
      // call is about to run. "No code" was decided by two reads (the direct
      // call, then the code) and the validator is a third: with no block
      // named, three nodes, or three moments, could answer them, and an
      // account deployed in between would have the signer's call run for it
      // although it has code. So where no block was named and the client can
      // name its head, the whole check is taken again at that one block.
      if ((code === undefined || code === "0x") && blockNumber === undefined && typeof client.getBlockNumber === "function") {
        let head: bigint;
        try {
          head = await client.getBlockNumber({ cacheTime: 0 });
        } catch (error) {
          throw noAnswer(error);
        }
        // A head that is not a block number names nothing: the pass below
        // would be this one again, without end. No answer, then.
        if (typeof head !== "bigint") throw noAnswer(new Error(`getBlockNumber answered ${String(head)}, not a block number`));
        // A node that has not reached the head another node just named
        // cannot answer at it: tried again, briefly, before giving up as
        // unavailable (the floor has spent the nonce by now).
        for (let attempt = 1; ; attempt++) {
          try {
            return await verify({ address, message, signature, blockNumber: head });
          } catch (error) {
            if (!(error instanceof VerifierUnavailable) || attempt >= PINNED_ATTEMPTS) throw error;
            await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
          }
        }
      }
      if (code !== undefined && code !== "0x") {
        // Code is there now. Either it answered nothing a moment ago (a
        // fallback that returns empty), or the account was deployed between
        // the two reads (or another node answered the second). Told apart
        // by asking once more: an account that now has code answers for
        // itself. Never the wrapper's call for an account that has code.
        const again = await askAccount(address, encodeFunctionData({ abi: erc1271Abi, functionName: "isValidSignature", args: [hash, wrapped.inner] }), blockNumber);
        if (!again.reverted && again.data !== undefined && again.data !== "0x") {
          if (again.data.slice(0, 66).toLowerCase() === ERC1271_YES) return true;
        }
        return special ? viaViem(wrapped.inner) : false;
      }
      // No code, an ERC-6492 signature, and the issuer accepts
      // counterfactual accounts: the wrapper's call has to run, since it is
      // what deploys the account. On a chain that verifies its own way,
      // through viem, wrapper and all.
      if (special) return viaViem(signature, true);
      const answer = await askValidator(
        encodeDeployData({ abi: erc6492ValidatorAbi, bytecode: ERC6492_VALIDATOR_BYTECODE, args: [address, hash, signature] }),
        blockNumber,
      );
      if (answer.reverted) return false;
      // The validator returns one byte: 0x01 for valid, 0x00 for not. No
      // data at all is not an answer from the validator.
      // (`null`, which some nodes answer for a block they have not reached, included.)
      if (typeof answer.data !== "string" || answer.data === "0x") throw new VerifierUnavailable("the signature check could not be taken: the chain call returned nothing");
      try {
        return hexToBigInt(answer.data) === 1n;
      } catch {
        return false;
      }
    }
  }
  return { verify };
}
