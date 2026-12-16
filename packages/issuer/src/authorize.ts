import { isAddressEqual, type Address, type Hex } from "viem";
import { parseChallenge, sameToken, tokenRef, type AuthError, type ParsedChallenge, type TokenRef } from "@erc8426/core";

import type { ResolvedIssuerConfig } from "./config.js";
import type { ChainReader } from "./chain.js";
import { checkEntitlement, type EntitlementPolicy, type EntitlementResult } from "./entitlement.js";
import { VerifierUnavailable, signedByOwnKey, type SignatureVerifier } from "./signature.js";
import type { NonceStore } from "./stores.js";

/// How far ahead of the verifier's clock a challenge's Issued At may be:
///  enough for the clocks of two instances behind one load balancer to
///  differ, and no more.
export const MAX_ISSUED_AT_AHEAD_MS = 60_000;

/// How many times the second signature check (at a named block) is tried
///  when the chain gives no answer, as the admitting read is.
const SECOND_CHECK_ATTEMPTS = 3;

export interface AuthorizeDeps {
  config: ResolvedIssuerConfig;
  nonces: NonceStore;
  verifier: SignatureVerifier;
  chain: ChainReader;
  entitlement: EntitlementPolicy;
  /// Epoch milliseconds.
  now: () => number;
  /// Check (2) taken at a head the node has just named, for a request that
  ///  sets `atHead`. Resolves to null when the reader cannot name a block
  ///  (the read is then taken at the reader's own tag); throws when the read
  ///  could not be taken.
  readAtHead?: (request: { token: TokenRef; account: Address; action: string; now: number }) => Promise<{ result: EntitlementResult; block: bigint } | null>;
}

/// A presented proof and what the verifier is being asked to do with it. The
///  chain id and contract are deliberately absent: they are the verifier's
///  own (its config), and a request never gets to name them.
export interface AuthorizeInput {
  message: string;
  signature: Hex;
  tokenId: string;
  action: string;
  /// A fresh entitlement read the caller already took for this request, for
  ///  `account`, moments ago. Used in place of check (2) only when `account`
  ///  is the challenge's claimed account, so the read is taken once per
  ///  request and never for the wrong account.
  freshRead?: { account: Address; result: EntitlementResult };
  /// Take check (2) at a head the node has just named and report that block
  ///  (`block` on the result). Set for a claim, under both bindings, so
  ///  that the read that admits the account is the read that dates its
  ///  pass. Ignored where `freshRead` applies or no block can be named.
  atHead?: boolean;
}

export type AuthorizeResult =
  | {
      ok: true;
      /// The proven, entitled account.
      account: Address;
      /// The entitlement that admitted it ("owner", "rental", "delegate").
      via: string;
      token: TokenRef;
      challenge: ParsedChallenge;
      /// The block check (2) was read at, when the request set `atHead` and
      ///  the reader could name one.
      block?: bigint;
      /// Whether the signature is the claimed account's own key's (an
      ///  externally owned account, or one with an EIP-7702 delegation).
      ///  False for a contract account: something other than a key decides
      ///  who can sign for it, and that can change while the account goes on
      ///  holding the token.
      ownKey: boolean;
    }
  | {
      ok: false;
      error: AuthError;
      /// Set on `not_owner` only: the account whose proof was verified and
      ///  which the fresh read then found not entitled.
      account?: Address;
      /// Set on `not_owner` only, when the request set `atHead` and the
      ///  reader could name a block: the block the refusing read was taken
      ///  at. A refusal on a read from before a block the issuer holds for
      ///  the pass is no verdict on the account, and is answered
      ///  `read_failed` (see `IssuerInternals.observe`).
      block?: bigint;
    };

/// The two-check floor (Authorization of pass-reachable actions).
///
///  Check (1), the control proof: every challenge field is checked against
///  what the verifier itself holds (its identity, the nonce it issued and
///  what it issued it for, its clock, the token it serves, the action being
///  executed) and never against values supplied with the request. Check (2),
///  the fresh entitlement read, runs last and unconditionally.
///
///  The nonce is spent before anything after it runs, so one presentation
///  spends it whether or not the rest succeeds and a failed attempt cannot be
///  retried with the same proof.
export async function authorize(input: AuthorizeInput, deps: AuthorizeDeps): Promise<AuthorizeResult> {
  const { config } = deps;
  const nowMs = deps.now();

  // The token this verifier serves, from its own config.
  let served: TokenRef;
  try {
    served = tokenRef(config.chainId, config.contract, input.tokenId, config.standard);
  } catch {
    return { ok: false, error: "binding_mismatch" };
  }

  // Parse. A message missing any floor field (domain, address, chain id,
  // nonce) is not a challenge.
  const parsed = parseChallenge(input.message);
  if (!parsed) return { ok: false, error: "invalid_message" };

  // Issued At is when the message was written, and the verifier writes its
  // challenges from its own clock. A message with none, or with one well
  // ahead of that clock, is not a challenge this verifier wrote. Not what
  // stops a replay (the nonce and its record do); refused before the nonce
  // is looked at, like every other message that is not a challenge.
  if (!parsed.issuedAt || parsed.issuedAt.getTime() > nowMs + MAX_ISSUED_AT_AHEAD_MS) return { ok: false, error: "invalid_message" };

  // Verifier identity: keeps a challenge signed for one issuer from being
  // presented to another that gates the same token.
  if (parsed.domain !== config.domain) return { ok: false, error: "domain_mismatch" };

  // Single-use nonce issued by this verifier, spent atomically. A replay
  // finds it gone. The record also pins the account the challenge was issued
  // to, so a message rebuilt around a live nonce for some other account is
  // refused here.
  const record = await deps.nonces.consume(parsed.nonce);
  if (!record || !isAddressEqual(record.account, parsed.address)) return { ok: false, error: "nonce_invalid" };

  // Expiration, by the verifier's clock, capped at the expiry the verifier
  // issued: a message that claims a later expiry than its nonce was issued
  // with does not extend its life.
  if (!parsed.expirationTime) return { ok: false, error: "challenge_expired" };
  const expiresAt = Math.min(parsed.expirationTime.getTime(), record.expiresAt);
  if (!(nowMs < expiresAt)) return { ok: false, error: "challenge_expired" };
  if (parsed.notBefore && parsed.notBefore.getTime() > nowMs) return { ok: false, error: "not_yet_valid" };

  // Exact binding: chain id, token (chain, contract, id as one CAIP-19 id),
  // and action, each against the verifier's own target, and against what the
  // nonce was issued for. A proof for action A or token X is refused for B
  // or Y; a proof for a chain or contract this verifier does not serve is
  // refused whoever issued it.
  const bound =
    parsed.chainId === config.chainId &&
    parsed.token !== null &&
    sameToken(parsed.token, served) &&
    parsed.action === input.action &&
    record.tokenId === served.tokenId &&
    record.action === input.action;
  if (!bound) return { ok: false, error: "binding_mismatch" };

  // Signature for the claimed account (EOA, ERC-1271 or ERC-6492, per the
  // verifier). A verifier that throws has not validated anything. One throw
  // is not a refusal: `VerifierUnavailable` says the check could not be
  // taken (the chain call behind a contract account's validation got no
  // answer). That is a failed read, retryable, and never told to the holder
  // as a wrong signature. The nonce is spent all the same: the client's next
  // step is a fresh challenge.
  let valid: boolean;
  try {
    valid = await deps.verifier.verify({ address: parsed.address, message: input.message, signature: input.signature });
  } catch (error) {
    if (unavailable(error)) return { ok: false, error: "read_failed" };
    valid = false;
  }
  if (!valid) return { ok: false, error: "signature_invalid" };
  // Whose signature it is, told offline: the account's own key (bare, or
  // inside one ERC-6492 or ERC-8010 wrapper), or not.
  const ownKey = await signedByOwnKey(parsed.address, input.message, input.signature);

  // Check (2): the fresh entitlement read, now. It closes the transfer
  // window. A read that could not be taken fails closed as retryable and is
  // never reported as a verdict on the account.
  let entitled: EntitlementResult;
  let block: bigint | undefined;
  if (input.freshRead && isAddressEqual(input.freshRead.account, parsed.address)) {
    entitled = input.freshRead.result;
  } else {
    try {
      const atHead =
        input.atHead && deps.readAtHead ? await deps.readAtHead({ token: served, account: parsed.address, action: input.action, now: nowMs }) : null;
      if (atHead) {
        entitled = atHead.result;
        block = atHead.block;
      } else {
        entitled = await checkEntitlement(deps.entitlement, {
          token: served,
          account: parsed.address,
          action: input.action,
          reader: deps.chain,
          now: nowMs,
        });
      }
    } catch {
      return { ok: false, error: "read_failed" };
    }
  }
  if (!entitled.entitled) return { ok: false, error: "not_owner", account: parsed.address, ...(block === undefined ? {} : { block }) };

  // A contract account's signature was checked in whatever state the node
  // that answered had, and what such an account answers depends on state:
  // who controls it now. So the signature is checked again AT a named block,
  // on every route (a claim, a signed action, a rotate request): the block
  // the claim is admitted at where there is one, since the entitlement and
  // the controller are read there, and otherwise a head the reader names
  // now. A node asked for a block it has not reached either refuses or, on
  // some networks, answers `null` or `0x`; the verifier's call carries a
  // marker that proves it ran, so both are "no answer" (503, tried again)
  // where a node that lags behind a change of control would otherwise have
  // vouched for the previous controller.
  //
  // What this does not close: a node that answers from another block's state
  // whatever block is named; a head that is itself named by a node behind
  // the change (the check is then taken in that node's past, as every read
  // of this request may be: the lag the spec accepts as a wider transfer
  // window), and a reader that names no head at all (`blockTag` "safe" or
  // "finalized", or a ChainReader with no `blockNumber`), where the
  // signature is checked once, at the verifier's own tag.
  if (!ownKey) {
    let at = block;
    if (at === undefined && typeof deps.chain.blockNumber === "function") {
      try {
        at = await deps.chain.blockNumber();
      } catch {
        return { ok: false, error: "read_failed" };
      }
    }
    if (at !== undefined) {
      // Tried again like the admitting read: the nonce is spent, and a node
      // that lacks the block it was just asked about a moment ago usually
      // has it on the next try.
      let stillValid = false;
      for (let attempt = 1; ; attempt++) {
        try {
          stillValid = await deps.verifier.verify({ address: parsed.address, message: input.message, signature: input.signature, blockNumber: at });
          break;
        } catch (error) {
          if (!unavailable(error)) break;
          if (attempt >= SECOND_CHECK_ATTEMPTS) return { ok: false, error: "read_failed" };
          await new Promise((resolve) => setTimeout(resolve, 100 * attempt));
        }
      }
      if (!stillValid) return { ok: false, error: "signature_invalid" };
    }
  }

  return { ok: true, account: parsed.address, via: entitled.via, token: served, challenge: parsed, ownKey, ...(block === undefined ? {} : { block }) };
}

function unavailable(error: unknown): boolean {
  return error instanceof VerifierUnavailable || (error as { name?: unknown } | null)?.name === "VerifierUnavailable";
}
