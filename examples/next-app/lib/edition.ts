import { parseAbi, type Address, type Hex } from "viem";
import { after } from "next/server";
import { assetId, walletPassAbi, type PassContent } from "@erc8426/core";
import {
  ActionError,
  contractAccountController,
  createIssuer,
  newAttempt,
  kvRateLimiter,
  kvStores,
  watchPassUpdates,
  watchTransfers1155,
  type ActionDefinition,
  type Issuer,
  type IssuerProvider,
} from "@erc8426/issuer";
import { appleFormatProvider, createApnsClient, MemoryApplePassStore, type AppleFormatProvider } from "@erc8426/apple";
import { googleFormatProvider, googleWalletClient } from "@erc8426/google";

import type { EditionEnv } from "./config";
import { issuerClientKey } from "./caller";
import { redisApplePassStore, redisGoogleObjectStore, storeKv } from "./kv";
import { allowSpend } from "./limits";
import { shortHex } from "./pet";
import { solidPng } from "./png";
import { previewProvider } from "./previewProvider";
import { getRuntime, owedAfter, owedAtStart, type Runtime } from "./server";
import { onShutdown } from "./shutdown";

/// The ERC-1155 edition: a second issuer in the same app, for the working
/// draft of the ERC-1155 binding. It shares the chain client, the store, the
/// operator and the wallet credentials with the pet issuer and nothing else:
/// its own contract, its own path (/edition-pass), its own records.
///
/// What differs from the pet: there is no "the owner". A pass belongs to a
/// pair, an id and an account, and an account is entitled while a fresh
/// `balanceOf(account, id)` is at least 1. Sending away one unit of three
/// changes nothing; sending the last one retires that account's links.
///
/// The action is a vote: one unit, one vote. It is the case that shows why a
/// balance is not a unit. The fresh read admits the request (the account
/// holds now), but it is the contract that decides what the vote weighs: the
/// balance at the proposal's snapshot. A unit that moves to another account
/// after the snapshot cannot vote again, however many accounts it visits.

export const editionAbi = parseAbi([
  "struct Proposal { uint256 id; uint48 snapshot; uint48 closes; uint256 yes; uint256 no; string title; }",
  "struct Ballot { uint8 choice; uint8 source; uint208 weight; }",
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function totalSupply(uint256 id) view returns (uint256)",
  "function claimed(uint256 id, address account) view returns (uint256)",
  "function claimLimit() view returns (uint256)",
  "function open(uint256 id) view returns (bool)",
  "function passURI(uint256 id) view returns (string)",
  "function claim(uint256 id, uint256 amount)",
  "function safeTransferFrom(address from, address to, uint256 id, uint256 value, bytes data)",
  "function proposalCount() view returns (uint256)",
  "function proposal(uint256 proposalId) view returns (Proposal)",
  "function ballotOf(uint256 proposalId, address account) view returns (Ballot)",
  "function votable(uint256 proposalId) view returns (bool)",
  "function linkVotable(uint256 proposalId) view returns (bool)",
  "function linkCloses(uint256 proposalId) view returns (uint48)",
  "function votingPower(uint256 proposalId, address account) view returns (uint256)",
  "function propose(uint256 id, string title, uint48 duration) returns (uint256)",
  "function castVoteFor(address account, uint256 proposalId, bool support, bool signed)",
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
  "error VoteEditionNotVotable(uint256 proposalId)",
  "error VoteEditionNoVotingPower(uint256 proposalId, address account)",
  "error VoteEditionAlreadyVoted(uint256 proposalId, address account)",
  "error VoteEditionLinkVotingClosed(uint256 proposalId, uint48 linkCloses)",
  "error VoteEditionNotOperator(address caller)",
  "error VoteEditionUnknownProposal(uint256 proposalId)",
]);

export const VOTE_ACTIONS = ["vote-yes", "vote-no"] as const;
export type VoteAction = (typeof VOTE_ACTIONS)[number];
const VOTE_LABEL: Record<VoteAction, string> = { "vote-yes": "Vote yes", "vote-no": "Vote no" };

/// How long a demo proposal stays open. One is open at a time: the next can
/// be opened when this one has closed, so nobody can cut a vote short by
/// opening another, and holders hear of a new proposal at most this often.
export const PROPOSAL_SECONDS = 5 * 60;
const EDITION_COLOR = "#3b2f63";

export interface ProposalView {
  proposalId: string;
  title: string;
  snapshot: number;
  closes: number;
  yes: string;
  no: string;
  votable: boolean;
  /// Whether a vote by a pass link is still accepted, and the last second
  ///  it is. Links close before the vote does, so that a link vote can
  ///  always still be overruled with a signature.
  linkVotable: boolean;
  linkCloses: number;
}

export interface BallotView {
  /// Voting power on the proposal: the balance at its snapshot.
  power: string;
  choice: "none" | "yes" | "no";
  /// False for a vote cast through a pass link.
  signed: boolean;
  /// How the vote arrived: a pass link, a signature relayed by the issuer,
  ///  or a transaction the holder sent.
  source: "none" | "link" | "signed" | "direct";
}

const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/// The proposal a signed vote names: `params.proposalId` beside the proof.
/// Null when it names none or names nonsense. A pass link names nothing: the
/// issuer minted it for one proposal and says which (the action's `subject`).
function namedProposal(params: unknown): string | null {
  const raw = (params as { proposalId?: unknown } | null)?.proposalId;
  const text = typeof raw === "number" || typeof raw === "bigint" ? raw.toString() : typeof raw === "string" ? raw : "";
  return /^[1-9][0-9]{0,30}$/.test(text) ? text : null;
}

// By class name, not instanceof: a dev server can load viem twice (once for
// the route, once for the client it was handed), and an error from one copy
// is not an instance of the other copy's class. Then every refusal the
// contract gave by name came out as 502 action_failed.
function revertName(e: unknown): string | undefined {
  const walk = (e as { walk?: (fn: (x: unknown) => boolean) => unknown } | null)?.walk;
  if (typeof walk !== "function") return undefined;
  const reverted = walk.call(e, (x) => (x as { name?: string } | null)?.name === "ContractFunctionRevertedError") as { data?: { errorName?: string } } | null;
  return reverted?.data?.errorName;
}

export interface EditionRuntime {
  rt: Runtime;
  edition: EditionEnv;
  issuer: Issuer;
  apple: AppleFormatProvider | null;
  /// The newest proposal, or null when none was ever opened.
  currentProposal(): Promise<ProposalView | null>;
  /// An account's power and ballot on a proposal.
  ballot(proposalId: string, account: Address): Promise<BallotView>;
  /// Tell every pass of the edition that its content changed, now, for a
  ///  PassUpdate emitted at `blockNumber`. The catch-up then leaves that log
  ///  alone, so holders are told once.
  announce(blockNumber: bigint): Promise<void>;
  /// One at a time across instances: true when this caller may go on to
  ///  open a proposal. The hold lapses by itself.
  proposalGate(): Promise<boolean>;
  /// Catch up with the chain: read every issued account's balance, and apply
  ///  transfer and PassUpdate logs since the last call.
  sync(): Promise<{ checked: number; retired: number; transfers: number; updates: number } | null>;
}

const g = globalThis as unknown as { __erc8426Edition?: { key: string; runtime: Promise<EditionRuntime | null> } };

/// Null when no edition is configured.
export async function getEditionRuntime(): Promise<EditionRuntime | null> {
  const rt = await getRuntime();
  if (!rt.config.edition) return null;
  const key = `${rt.config.chainId}:${rt.config.edition.contract}:${rt.config.rpcUrl}`;
  if (g.__erc8426Edition?.key !== key) {
    g.__erc8426Edition = { key, runtime: createEditionRuntime(rt, rt.config.edition) };
    g.__erc8426Edition.runtime.catch(() => {
      g.__erc8426Edition = undefined;
    });
  }
  return g.__erc8426Edition.runtime;
}

async function createEditionRuntime(rt: Runtime, edition: EditionEnv): Promise<EditionRuntime> {
  const { config, publicClient, redis } = rt;
  const prefix = `erc8426-demo:${config.chainId}:${edition.contract.toLowerCase()}:`;
  const id = edition.id.toString();

  const contract = { address: edition.contract, abi: editionAbi } as const;
  const proposalById = async (proposalId: bigint): Promise<ProposalView> => {
    const [p, votable, linkVotable, linkCloses] = await Promise.all([
      publicClient.readContract({ ...contract, functionName: "proposal", args: [proposalId] }),
      publicClient.readContract({ ...contract, functionName: "votable", args: [proposalId] }),
      publicClient.readContract({ ...contract, functionName: "linkVotable", args: [proposalId] }),
      publicClient.readContract({ ...contract, functionName: "linkCloses", args: [proposalId] }),
    ]);
    return {
      proposalId: proposalId.toString(),
      title: p.title,
      snapshot: Number(p.snapshot),
      closes: Number(p.closes),
      yes: p.yes.toString(),
      no: p.no.toString(),
      votable,
      linkVotable,
      linkCloses: Number(linkCloses),
    };
  };
  const currentProposal = async (): Promise<ProposalView | null> => {
    const count = await publicClient.readContract({ ...contract, functionName: "proposalCount" });
    if (count === 0n) return null;
    // A proposal counts balances at the second it opened, and nothing can be
    // read of it until that second has ended on chain: no power, not
    // votable. Something that looks in that instant (the push that
    // announces the proposal, most of all) waits it out, or every pass
    // would be told "no vote on this one".
    let p = await proposalById(count);
    for (let i = 0; i < 8 && !p.votable && p.closes > Math.floor(Date.now() / 1000); i++) {
      await new Promise((r) => setTimeout(r, 500));
      p = await proposalById(count);
    }
    return p;
  };
  const ballot = async (proposalId: string, account: Address): Promise<BallotView> => {
    const [power, b] = await Promise.all([
      publicClient.readContract({ ...contract, functionName: "votingPower", args: [BigInt(proposalId), account] }),
      publicClient.readContract({ ...contract, functionName: "ballotOf", args: [BigInt(proposalId), account] }),
    ]);
    const source = (["none", "link", "signed", "direct"] as const)[b.source] ?? "none";
    return { power: power.toString(), choice: b.choice === 1 ? "yes" : b.choice === 2 ? "no" : "none", signed: b.source >= 2, source };
  };
  const balanceOf = (account: Address) =>
    publicClient.readContract({ address: edition.contract, abi: editionAbi, functionName: "balanceOf", args: [account, edition.id] });

  const render: Parameters<typeof createIssuer>[0]["render"] = async ({ token, owner, serial, links, linkSubjects, superseded, supersededReason }) => {
    const [held, proposal] = await Promise.all([balanceOf(owner).catch(() => null), currentProposal().catch(() => null)]);
    const mine = proposal ? await ballot(proposal.proposalId, owner).catch(() => null) : null;
    const power = mine ? BigInt(mine.power) : 0n;
    const voteText = !proposal
      ? "No proposal yet"
      : !mine
        ? "Unknown"
        : mine.choice !== "none"
          ? `${mine.choice === "yes" ? "Yes" : "No"} (${mine.signed ? "signed" : "by pass link"})`
          : power === 0n
            ? "No vote on this one"
            : proposal.votable
              ? "Not cast yet"
              : "Not cast";
    // The links are offered only while they can do something: the proposal
    // is open, the account has power on it, and it has not voted. A link
    // cannot change a vote, so after a vote they leave the pass.
    const canLinkVote = Boolean(proposal?.linkVotable && mine && mine.choice === "none" && power > 0n);
    const content: PassContent = {
      serial,
      style: "generic",
      organizationName: "ERC-8426 Edition",
      description: `Edition ${token.tokenId}, held by ${shortHex(owner)}`,
      title: "Edition Pass",
      headline: `Edition ${token.tokenId}`,
      colors: { background: EDITION_COLOR, foreground: "#ffffff", label: "#dcd6f0" },
      header: [{ key: "token", label: "EDITION", value: `#${token.tokenId}` }],
      primary: [
        {
          key: "held",
          label: superseded ? "STATUS" : "HELD",
          value: superseded ? (supersededReason === "reset" ? "Links reset" : "No longer held") : held === null ? "Unknown" : `${held} ${held === 1n ? "unit" : "units"}`,
          changeMessage: "You now hold %@",
        },
      ],
      secondary: [
        { key: "proposal", label: proposal ? `PROPOSAL ${proposal.proposalId}` : "PROPOSAL", value: proposal ? proposal.title : "None open", changeMessage: "New proposal: %@" },
        { key: "vote", label: "YOUR VOTE", value: voteText, changeMessage: "Your vote: %@" },
      ],
      auxiliary: proposal ? [{ key: "power", label: "VOTES AT SNAPSHOT", value: mine ? mine.power : "?" }] : [],
      back: [
        ...(proposal
          ? [
              { key: "tally", label: `Proposal ${proposal.proposalId} when this pass last updated`, value: `Yes ${proposal.yes}, No ${proposal.no}. Closes ${new Date(proposal.closes * 1000).toISOString()}` },
            ]
          : []),
        { key: "contract", label: "Issuing contract (ERC-1155)", value: edition.contract },
        { key: "chain", label: "Chain", value: String(config.chainId) },
        { key: "owner", label: "Issued to", value: owner },
        {
          key: "about",
          label: "About this pass",
          value:
            "This pass belongs to one account's holding of this edition. Every holder has their own. One unit is one vote, counted from what the account held when the proposal opened, so a unit cannot vote twice by moving. The links below cast this account's vote without a signature. Each is made for one proposal and stops working when that proposal closes, so anyone who has seen one of them can cast this account's first vote on that proposal and on no other. A copy of this whole pass is different: it is sent each new link, until the holder resets the pass. Links stop being accepted before a vote closes, and the holder can replace a link vote with a signed vote on the demo site in the time that is left.",
        },
      ],
      // Each link was minted by the issuer for the open proposal (the
      // action's `subject`) and ends with it. The URL carries no proposal:
      // which one it votes on is in the issuer's record of the link, and
      // that is the proposal the label names. A link is shown only when it
      // is for the proposal this pass is describing: a render that reached a
      // node behind the newest proposal shows none, and the link stays.
      links:
        superseded || !canLinkVote
          ? []
          : VOTE_ACTIONS.filter((a) => links[a] && linkSubjects[a] === proposal!.proposalId).map((a) => ({
              key: a,
              label: `${VOTE_LABEL[a]} on proposal ${linkSubjects[a]}`,
              url: links[a]!,
            })),
      barcode: { format: "qr", message: assetId(token), altText: `Edition #${token.tokenId}` },
    };
    return content;
  };

  const providers: IssuerProvider[] = [previewProvider()];
  let apple: AppleFormatProvider | null = null;
  if (config.apple) {
    const a = config.apple;
    const store = redis ? redisApplePassStore(redis, prefix) : new MemoryApplePassStore();
    const apns = a.apns
      ? createApnsClient({ certificate: { cert: a.signerCert, key: a.signerKey, passphrase: a.signerKeyPassphrase }, passTypeIdentifier: a.passTypeIdentifier, store })
      : undefined;
    apple = appleFormatProvider({
      passTypeIdentifier: a.passTypeIdentifier,
      teamIdentifier: a.teamIdentifier,
      certificates: { signerCert: a.signerCert, signerKey: a.signerKey, signerKeyPassphrase: a.signerKeyPassphrase, wwdr: a.wwdr },
      origin: config.baseUrl,
      // Its own PassKit web service, mounted by app/apple-edition/[...path].
      basePath: "/apple-edition",
      store,
      ...(apns ? { apns } : {}),
      images: {
        icon: { data: solidPng(29, 29, EDITION_COLOR), data2x: solidPng(58, 58, EDITION_COLOR), data3x: solidPng(87, 87, EDITION_COLOR) },
        logo: { data: solidPng(160, 50, EDITION_COLOR), data2x: solidPng(320, 100, EDITION_COLOR) },
      },
    });
    providers.push(apple);
  }
  if (config.google) {
    providers.push(
      googleFormatProvider({
        ...(redis ? { store: redisGoogleObjectStore(redis, prefix) } : {}),
        client: googleWalletClient({ serviceAccount: config.google.serviceAccount, issuerId: config.google.issuerId }),
        classSuffix: edition.googleClassSuffix,
        origins: [new URL(config.baseUrl).origin],
        unhostedImages: "omit",
        messageFor: () => ({ header: "Your edition pass changed", body: "Open the pass to see it." }),
        onError: (err, where) => console.warn(`[google edition] ${where}: ${err.message}`),
      }),
    );
  }

  // A vote, relayed by the operator. Reachable from the link on the pass
  // (capability path) and with a signature (signed path); the contract is
  // told which, and treats them differently. What makes it safe as a link is
  // enforced on chain, not here.
  const vote = (action: VoteAction): ActionDefinition => ({
    description: `${VOTE_LABEL[action]} on the open proposal`,
    capability: true,
    bound:
      "At most one vote per account per proposal, enforced on chain. A link is made for one proposal and ends when that proposal closes, so over its life it can cast the account's first vote on that one proposal. Each vote's weight is the account's balance at that proposal's snapshot, so a unit that moves to another account cannot vote again. A link vote cannot change a vote already cast. Links stop being accepted for the last fifth of a voting period, and the holder can replace a link vote with a signed vote until the proposal closes. A vote moves no tokens and no value, and cannot transfer, approve or change any balance or entitlement.",
    // The proposal this pass's link is for: the open one, until it closes.
    // Through the last fifth of the period, when the contract refuses link
    // votes, the link still resolves, so a late tap is told why.
    async subject() {
      const p = await currentProposal();
      return p && p.votable ? p.proposalId : null;
    },
    // What ends a link: its own proposal has closed. The proposal is asked
    // for by id. A node that has not reached its opening reverts
    // (VoteEditionUnknownProposal), which throws here: that is "could not be
    // told", and the link stays. "Not votable" alone is not "closed", since
    // a proposal is not votable in the second it opens either.
    async subjectClosed({ subject }) {
      const p = await proposalById(BigInt(subject));
      return !p.votable && p.closes < Math.floor(Date.now() / 1000);
    },
    async execute({ account, path, request, params, subject, notifyUpdate }) {
      // A link votes on the proposal it was minted for, from the issuer's
      // record. A signed request says which proposal. It is never "the
      // newest one": a new proposal can open between a pass being read and
      // a vote being cast.
      const proposalId = path === "capability" ? (subject ?? null) : namedProposal(params);
      if (!proposalId) throw new ActionError(400, "proposal_required", "The request does not say which proposal the vote is for.");
      const proposal = { proposalId };
      const support = action === "vote-yes";
      // Each relayed vote is a transaction the operator pays for.
      if (!(await allowSpend(rt, "vote", request, 60, 3000))) {
        throw new ActionError(429, "rate_limited", "This demo relays a limited number of votes per visitor per day.");
      }
      let hash: Hex;
      try {
        hash = await rt.withOperator(async (nonce) => {
          const { request } = await publicClient.simulateContract({
            account: rt.operator.account,
            ...contract,
            functionName: "castVoteFor",
            args: [account, BigInt(proposal.proposalId), support, path === "signed"],
          });
          return rt.operator.writeContract({ ...request, nonce });
        });
      } catch (e) {
        const name = revertName(e);
        if (name === "VoteEditionUnknownProposal") throw new ActionError(404, "unknown_proposal", `There is no proposal ${proposal.proposalId}.`);
        if (name === "VoteEditionNotVotable") throw new ActionError(409, "voting_closed", `Proposal ${proposal.proposalId} is not open for votes.`);
        if (name === "VoteEditionNoVotingPower") {
          throw new ActionError(409, "no_voting_power", `This account held no unit when proposal ${proposal.proposalId} opened, so it has no vote on it. Units that arrive after the snapshot do not carry a vote.`);
        }
        if (name === "VoteEditionLinkVotingClosed") {
          throw new ActionError(409, "link_voting_closed", `Pass links are no longer accepted for proposal ${proposal.proposalId}: the last part of a vote is kept for votes that can overrule a link. You can still vote with a signature on the demo site until it closes.`);
        }
        if (name === "VoteEditionAlreadyVoted") {
          throw new ActionError(
            409,
            "already_voted",
            path === "signed" ? "This account has already cast a signed vote on this proposal." : "This account has already voted. A pass link cannot change a vote; the holder can, with a signature.",
          );
        }
        console.warn(`[edition vote] ${(e as Error).message.split("\n")[0]}`);
        throw new ActionError(502, "action_failed", "The vote transaction could not be sent.");
      }
      const receipt = await publicClient.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new ActionError(502, "action_failed", "The vote transaction reverted.");
      await notifyUpdate();
      // `message` is what the phone shows after Confirm on a pass link.
      const title = await proposalById(BigInt(proposal.proposalId)).then((p) => p.title, () => null);
      const message = `You voted ${support ? "Yes" : "No"} on proposal ${proposal.proposalId}${title ? `: ${title}` : ""}. Your pass will update in a moment.`;
      return { action, proposalId: proposal.proposalId, support, signed: path === "signed", transactionHash: hash, message };
    },
  });

  const issuer = createIssuer({
    domain: config.domain,
    baseUrl: config.baseUrl,
    basePath: "/edition-pass",
    chainId: config.chainId,
    contract: edition.contract,
    standard: "erc1155",
    mode: "gated",
    publicClient,
    // Holders that are contract accounts: who controls a token bound account,
    // and the owners of a Safe, are read at each claim and before a link or a
    // download is answered. Somebody who left no longer holds working links
    // (docs/security.md, "Contract accounts whose controller changes").
    contractAccounts: { readController: contractAccountController(publicClient) },
    ...(process.env.ISSUER_LINK_SECRET ? { linkSecret: process.env.ISSUER_LINK_SECRET } : {}),
    ...(redis ? { stores: kvStores(storeKv(redis), { chainId: config.chainId, contract: edition.contract, prefix: `${prefix}issuer:` }) } : {}),
    rateLimit: {
      ...(redis ? { limiter: kvRateLimiter(storeKv(redis), { prefix: `${prefix}rl:` }) } : {}),
      clientKey: issuerClientKey(),
    },
    providers,
    render,
    capability: {
      enabled: true,
      // What a phone shows when a vote link on the pass is tapped. It says
      // which proposal the vote is for, and nothing happens until Confirm.
      async confirmPage(ctx) {
        const proposalId = ctx.subject ?? null;
        const found = proposalId ? await proposalById(BigInt(proposalId)).catch(() => null) : null;
        const support = ctx.action === "vote-yes" ? "Yes" : "No";
        const shell = (title: string, body: string) =>
          new Response(
            `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1.25rem}button{font:inherit;padding:.75rem 1.5rem;border-radius:.5rem;border:0;background:#3b2f63;color:#fff}small{color:#666}</style></head><body>${body}</body></html>`,
            { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
          );
        if (!found) return shell("This link is out of date", "<h1>This link is out of date</h1><p>It does not name a proposal. Open your pass again and use the link it shows now.</p>");
        if (!found.votable) return shell("Voting is closed", `<h1>Voting is closed</h1><p>Proposal ${escapeHtml(found.proposalId)}, ${escapeHtml(found.title)}, is no longer open for votes.</p>`);
        if (!found.linkVotable) {
          return shell(
            "Links have closed",
            `<h1>Links have closed for this vote</h1><p>Proposal ${escapeHtml(found.proposalId)}: <strong>${escapeHtml(found.title)}</strong></p><p><small>The last part of a vote is kept for votes that can overrule a link, so a link cannot land too late to be undone. You can still vote with a signature on the demo site until the proposal closes.</small></p>`,
          );
        }
        // A link votes once. Someone who comes back to this page (the back
        // button, an old tab) is told so, and is not offered a button that
        // can only be refused. Reading a ballot changes nothing.
        const cast = ctx.account ? await ballot(found.proposalId, ctx.account).catch(() => null) : null;
        if (cast && cast.choice !== "none") {
          return shell(
            "Already voted",
            `<h1>You already voted ${cast.choice === "yes" ? "Yes" : "No"}</h1><p>Proposal ${escapeHtml(found.proposalId)}: <strong>${escapeHtml(found.title)}</strong></p><p><small>A link on the pass votes once and cannot change a vote. While the proposal is open you can change it with a signature on the demo site.</small></p>`,
          );
        }
        return shell(
          `Vote ${support}`,
          `<h1>Vote ${support}?</h1><p>Proposal ${escapeHtml(found.proposalId)}: <strong>${escapeHtml(found.title)}</strong></p><form method="post" action="${escapeHtml(ctx.postUrl)}"><input type="hidden" name="action" value="${escapeHtml(ctx.action)}"><input type="hidden" name="attempt" value="${escapeHtml(newAttempt())}"><button type="submit">Confirm: vote ${support}</button></form><p><small>${escapeHtml(ctx.bound)}</small></p>`,
        );
      },
    },
    actions: Object.fromEntries(VOTE_ACTIONS.map((a) => [a, vote(a)])),
  });

  // For this binding a transfer is a hint. The issuer answers it with a fresh
  // read of the two accounts it names.
  if (config.watchers) {
    onShutdown(watchTransfers1155({ client: publicClient, issuer, pollingInterval: 1_000 }));
    onShutdown(watchPassUpdates({ client: publicClient, issuer, pollingInterval: 1_000 }));
    owedAtStart(issuer);
  }

  // Serverless catch-up, in the order of what matters.
  //
  // 1. The read over the issued accounts. It is the truth, needs no log, and
  //    runs first so that nothing in the log step can keep it from running.
  // 2. The logs since the cursor, one bounded span per call, walking forward
  //    and never skipping (a PassUpdate must not be lost to a quiet hour).
  //    A transfer log adds one thing the read cannot see: the block, which
  //    shows a balance that left and came back between two reads. Only logs
  //    that moved units between accounts with a pass are looked at. A node
  //    keeps old state for a while only, so a log read too late fails that
  //    second read and changes nothing: best effort, and reported as such.
  const SYNC_SPAN = 20_000n;
  const SYNC_EVERY = 60;
  let memoryCursor = edition.deployBlock;
  let memoryAnnounced = 0n;
  const sync = async () => {
    if (redis && (await redis.set(`${prefix}sync-lease`, "1", { nx: true, ex: SYNC_EVERY })) !== "OK") return null;
    const summary = await issuer.checkHoldings(id).catch((e: Error) => {
      console.warn(`[edition sync] holdings: ${e.message}`);
      return { checked: 0, retired: [] as Address[] };
    });

    const cursorKey = `${prefix}sync-cursor`;
    const stored = redis ? await redis.get(cursorKey) : null;
    const head = await publicClient.getBlockNumber();
    const from = stored ? BigInt(stored) : memoryCursor;
    let transfers = 0;
    let updates = 0;
    if (from <= head) {
      const to = head - from > SYNC_SPAN ? from + SYNC_SPAN : head;
      const [moved, changed] = await Promise.all([
        publicClient.getContractEvents({ address: edition.contract, abi: editionAbi, fromBlock: from, toBlock: to }),
        publicClient.getContractEvents({ address: edition.contract, abi: walletPassAbi, fromBlock: from, toBlock: to }),
      ]);
      // One read of the issued accounts, then the logs are filtered in
      // memory: a flood of transfers between strangers costs nothing more.
      const issued = new Set((await issuer.stores.passes.accounts!(id)).map((a) => a.toLowerCase()));
      const seen = new Set<string>();
      for (const log of moved) {
        const args = log.args as { from?: Address; to?: Address; id?: bigint; value?: bigint; ids?: readonly bigint[]; values?: readonly bigint[] };
        if (!args.from || !args.to || log.blockNumber === null) continue;
        const units = log.eventName === "TransferSingle" ? (args.id === edition.id ? (args.value ?? 0n) : 0n) : (args.ids ?? []).reduce((n, x, i) => (x === edition.id ? n + (args.values?.[i] ?? 0n) : n), 0n);
        // Zero units move nothing, and anyone can send them naming anyone.
        if (units === 0n) continue;
        if (!issued.has(args.from.toLowerCase()) && !issued.has(args.to.toLowerCase())) continue;
        const key = `${log.blockNumber}:${args.from.toLowerCase()}:${args.to.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        transfers++;
        await issuer.onTransfer(edition.id, args.from, args.to, log.blockNumber).catch((e: Error) => console.warn(`[edition sync] transfer hint: ${e.message}`));
      }
      // One fan-out however many PassUpdate logs the span holds, and none
      // for a log that `announce` already served.
      const served = redis ? BigInt((await redis.get(`${prefix}announced-block`)) ?? "0") : memoryAnnounced;
      const announced = changed.some((log) => {
        if (log.blockNumber !== null && log.blockNumber <= served) return false;
        const args = log.args as { tokenId?: bigint; fromTokenId?: bigint; toTokenId?: bigint };
        if (log.eventName === "PassUpdate") return args.tokenId === edition.id;
        return log.eventName === "BatchPassUpdate" && args.fromTokenId !== undefined && args.toTokenId !== undefined && args.fromTokenId <= edition.id && edition.id <= args.toTokenId;
      });
      if (announced) {
        updates = 1;
        await issuer.onPassUpdate(edition.id).catch((e: Error) => console.warn(`[edition sync] pass update: ${e.message}`));
      }
      const next = to + 1n;
      if (redis) await redis.set(cursorKey, next.toString());
      else memoryCursor = next;
    }
    return { checked: summary.checked, retired: summary.retired.length, transfers, updates };
  };

  const announce = async (blockNumber: bigint) => {
    if (redis) await redis.set(`${prefix}announced-block`, blockNumber.toString());
    else memoryAnnounced = blockNumber;
    // Wait out the snapshot second first (see currentProposal).
    await currentProposal();
    await issuer.onPassUpdate(edition.id);
  };
  let memoryGateUntil = 0;
  const proposalGate = async () => {
    if (redis) return (await redis.set(`${prefix}propose-gate`, "1", { nx: true, ex: 20 })) === "OK";
    if (Date.now() < memoryGateUntil) return false;
    memoryGateUntil = Date.now() + 20_000;
    return true;
  };

  return { rt, edition, issuer, apple, currentProposal, ballot, announce, proposalGate, sync };
}

/// On serverless hosts (no watchers), catch up after the response is sent,
/// then make the owed updates that are due and wait for the ones this
/// function put off (see syncAfter in lib/server.ts).
export function editionSyncAfter(ed: EditionRuntime): void {
  if (ed.rt.config.watchers) return;
  after(() =>
    ed
      .sync()
      .then(() => undefined, (e: Error) => console.warn(`[edition sync] ${e.message}`))
      .then(() => owedAfter(ed.issuer)),
  );
}
