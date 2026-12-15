import { getAddress, isAddress } from "viem";
import type { Address } from "viem";

/// Storage seams. Every store is async so the same issuer runs on one
///  process with the in-memory stores and on many instances with a shared
///  key-value store behind `kvStores`.

/// What the verifier recorded when it issued a nonce: the challenge it went
///  into. `authorize` compares the presented message against this, so a nonce
///  is only good for the account, token and action it was issued for.
export interface NonceRecord {
  account: Address;
  tokenId: string;
  action: string;
  /// The issued challenge's Expiration Time, epoch milliseconds.
  expiresAt: number;
}

export interface NonceStore {
  /// Record a freshly issued nonce, retained for `ttlSeconds`.
  issue(nonce: string, record: NonceRecord, ttlSeconds: number): Promise<void>;
  /// Atomically spend a nonce: returns its record at most once, and null for
  ///  a nonce that was never issued, was already spent, or was evicted. Two
  ///  concurrent presentations of one nonce MUST NOT both succeed.
  consume(nonce: string): Promise<NonceRecord | null>;
}

/// The key a pass record is stored under. ERC-721: the token id, one record
///  per token. ERC-1155 binding (working draft): the id and the holding
///  account, one record per pair, since two accounts that hold the same id
///  hold two passes.
export function passKeyFor(tokenId: string, account?: string | null): string {
  return account ? `${tokenId}:${account.toLowerCase()}` : tokenId;
}

/// The key of a record: what `PassStore.put` MUST store it under and
///  `PassStore.get` is called with.
export function passRecordKey(record: Pick<PassRecord, "tokenId" | "account">): string {
  return passKeyFor(record.tokenId, record.account);
}

/// Pass state: per token (ERC-721), or per id and account (ERC-1155 draft).
export interface PassRecord {
  tokenId: string;
  /// ERC-1155 binding only: the account this record belongs to. Absent on
  ///  an ERC-721 record. Part of the record's key (`passRecordKey`).
  account?: Address;
  /// ERC-1155 binding only, and only for an issuer with no capability
  ///  links: the account fell below the minimum holding and its installed
  ///  pass was told so. The serial is kept, so the same card comes back when
  ///  the holding returns. The acquisition URLs were retired when it went
  ///  dark.
  dark?: boolean;
  /// ERC-1155 binding only: the newest block the node had when this account
  ///  was last issued the pass (decimal string), when the chain reader can
  ///  tell. A transfer log from an earlier block says nothing about this
  ///  pass: whatever the balance did then, the account was read as holding
  ///  afterwards and only then got its URLs.
  issuedAtBlock?: string;
  /// The newest block at which a later claim by the same account read it as
  ///  entitled (decimal string). A loss is acted on only when it is read at
  ///  or after the later of this and `issuedAtBlock`, so a node that lags
  ///  behind the holder's latest claim cannot take the pass. Kept apart
  ///  from `issuedAtBlock` because it does not say when the URLs were
  ///  issued: a transfer log is still tested against `issuedAtBlock`.
  heldAtBlock?: string;
  /// Set when `issuedAtBlock` and `heldAtBlock` are blocks a read was taken
  ///  at and found the account entitled (0.5.3 on). A record without it was
  ///  written by an earlier version: 0.5.0 stored a head no read was taken
  ///  at, and nothing in a record tells that block from a later version's.
  ///  So a block without this mark is not tested against: the pass counts
  ///  as having no block until a read dates it again.
  datedByRead?: true;
  /// ERC-1155 binding, and only on a record with no `datedByRead` block:
  ///  the newest block of a transfer log that named this account (decimal
  ///  string). A pass with no date has nothing to test a loss against, and
  ///  under this binding a transfer log only brings a read about, so the
  ///  block the log reported is kept and a loss read at that block or a
  ///  later one is acted on. Removed when the pass is dated.
  reportedAtBlock?: string;
  /// Kept while the pass is issued to no one after a retirement, and while
  ///  it is dark (ERC-1155): `block`, the block of the read or the transfer
  ///  log that retired it or took it dark (decimal string), and `found`,
  ///  the account which that read found entitled in the holder's place,
  ///  where it found one (ERC-721: the owner at that block, where the
  ///  entitlement policy admits it). A claim, a rotation request or a signed
  ///  action read before `block` is a failed read: the account it would
  ///  serve may be an earlier holder behind a node that has not reached the
  ///  loss. Only `found` is served on such a read, with a pass dated with
  ///  `block`. `generation` is the record's when this was written: an
  ///  instance of an earlier version copies members it does not know onto
  ///  the next record, and one that no longer matches is not read. Removed
  ///  when the pass is issued again. Absent where the reader names no head
  ///  and no transfer log gave a block: nothing can then be compared.
  lost?: { block: string; found?: Address; generation: number };
  /// Random pass serial (PassContent.serial). Stable for one holder so
  ///  platform updates land on the same card, replaced when the holder
  ///  changes. Never derived from the token id or the holder.
  serial: string;
  /// Rotation counter. Incremented by every rotation.
  generation: number;
  /// The account passes were last issued to. Null before the first issuance
  ///  and after an observed transfer. A proven claim by any other account is
  ///  that account's first claim (Gated acquisition).
  lastIssuedTo: Address | null;
  /// Only with `contractAccounts.readController`: who controlled
  ///  `lastIssuedTo` when this pass's URLs were issued to it. Null when the
  ///  account was read as having no controller other than itself (an
  ///  externally owned account). Absent on a record issued without the
  ///  option. A controller read later that differs retires the pass, as a
  ///  transfer does: the account still holds the token, but another party
  ///  now acts for it. Removed with the holder (an observed transfer, a
  ///  burn) and replaced by a claim.
  controller?: Address | null;
  /// Only with a `contractAccounts.readController` that names owners: the
  ///  owners of `of` (or of the contract that controls it) when the pass was
  ///  last claimed, and how many of them had to sign. `of` is
  ///  the account it was read for: an instance of an earlier version copies
  ///  members it does not know, and the owners of a seller say nothing about
  ///  the buyer's pass.
  owners?: { of: Address; list: Address[]; threshold: number };
  /// Counts the writes of this record by 0.8.0 on, on a store with `replace`.
  ///  Absent is 0.
  revision?: number;
  /// Capability action name to the SEED of its current link. The token in
  ///  the holder's URL is derived from the seed with `linkSecret` and is
  ///  never stored, so a read of this record yields no link.
  links: Record<string, string>;
  /// For an action with a `subject`: action name to the subject its current
  ///  link in `links` was minted for. Absent for every other action.
  linkSubjects?: Record<string, string>;
  /// Format key to the seed of its current download link, for providers the
  ///  issuer serves pass files for. Same derivation as `links`.
  downloads: Record<string, string>;
  /// Set by `kvStores` when the record was just read through from a 0.2.x
  ///  row (`${prefix}pass:${tokenId}`): its links were tokens, not seeds,
  ///  and are gone, and its installed passes still show them. The issuer
  ///  settles such a record on first use: a new serial with fresh links, and
  ///  the old serial pushed as superseded ("Links reset", re-add the pass).
  ///  Cleared by that rotation.
  migratedFrom?: "0.2";
  /// Fingerprint (`LinkKeyring.id`) of the `linkSecret` the link bindings
  ///  were last written under. When it differs from the running issuer's
  ///  (the secret was rotated, or a development process restarted with an
  ///  ephemeral one), the bindings are rewritten under the current secret
  ///  on the next load, so the holder's next claim gets working links
  ///  instead of a record whose links are dead forever. Absent on records
  ///  written before 0.3.1, which are re-bound the same way.
  linkKeyring?: string;
  /// Unix seconds of the last content change (the manifest's `updatedAt`).
  updatedAt: number;
  /// Unix seconds of the last rotation, or of creation.
  rotatedAt: number;
  /// The rate per pass (`updateRate`): Unix seconds, rounded up, of the
  ///  last time this pass was rendered for a signal. The next signal is
  ///  rendered at once when the interval has passed since, and at the end
  ///  of the interval otherwise. Kept in the record so the rate is one rate
  ///  for the pass on every instance. Removed with the serial (a new card
  ///  is not held back by what the card before it was sent), and when the
  ///  pass goes dark or has its acquisition URLs replaced. What a pass is
  ///  OWED is not in the record: see `PassStore.owe`.
  renderedAt?: number;
  /// SHA-256 (lowercase hex) of the content last pushed to this serial as
  ///  an update, when every provider took it. Content with the same digest
  ///  is not pushed again, until `pushedAt` is older than
  ///  `updateRate.pushUnchangedAfterSeconds`. A digest and never the
  ///  content: the content carries the pass's capability links, and a read
  ///  of the store alone yields none. Removed when `renderedAt` is, when a
  ///  push was refused or did not settle, and when a manifest or a pass
  ///  file hands out content with another digest: a copy then shows
  ///  something this does not name.
  pushedDigest?: string;
  /// Unix seconds of the push `pushedDigest` names. Kept and removed with
  ///  it.
  pushedAt?: number;
}

/// A pass with marks in the owed ledger, as `PassStore.owed` lists it.
export interface OwedPass {
  /// The pass's record key (`passRecordKey`).
  key: string;
  marks: string[];
}

export interface PassStore {
  /// `key` is a token id for ERC-721 and `passKeyFor(id, account)` for the
  ///  ERC-1155 binding.
  get(key: string): Promise<PassRecord | null>;
  /// Store under `passRecordKey(record)`. A store that keys on
  ///  `record.tokenId` alone serves ERC-721 only: under ERC-1155 every holder
  ///  of an id would overwrite the last. The record is stored whole, the
  ///  members this version does not know included: `get` returns what `put`
  ///  was given. A store that keeps named columns only loses what later
  ///  versions add (`renderedAt`, `pushedDigest`, `pushedAt`); the issuer
  ///  then renders and pushes for every signal, and says so once through
  ///  `onWarning`.
  put(record: PassRecord): Promise<void>;
  /// OPTIONAL: store a record only where there is none under its key, in one
  ///  atomic step (SQL `INSERT ... ON CONFLICT DO NOTHING`, Redis `SET NX`),
  ///  and say whether it was stored. Two claims that arrive together for a
  ///  pass that does not exist yet each find no record. With this one of
  ///  them makes it and the other is served the same one, on any number of
  ///  instances. Without it that holds within one instance only. REQUIRED
  ///  of a store that has `replace`.
  create?(record: PassRecord): Promise<boolean>;
  /// OPTIONAL: store `record` only where what is stored under its key is still
  ///  `read`, the record as `get` returned it, in one atomic step, and say
  ///  whether it was stored. Compare the whole record where you can: in SQL,
  ///  with the record in one jsonb column, `UPDATE ... SET record = $3 WHERE
  ///  key = $1 AND record = $2::jsonb`. With a column for each member compare
  ///  `revision` (an integer column, handed back by `get` as a number), which
  ///  every write by this version moves, and mind the rows
  ///  an earlier version wrote, which have none: `WHERE key = $1 AND
  ///  COALESCE(revision, 0) = $2`, with `$2` as `read.revision ?? 0`. (An
  ///  instance of 0.7.0 on the same table does not move it: there, do not run
  ///  the two versions side by side.)
  ///
  ///  The issuer reads a record, asks the chain, and writes it back; with this
  ///  a write that would land over another one's is refused, and the issuer
  ///  looks again. Without it the later write wins: in the moment a token or
  ///  an account changes hands, a late write by one request can undo the claim
  ///  another was just served.
  replace?(record: PassRecord, read: PassRecord): Promise<boolean>;
  /// OPTIONAL, all four or none: the owed ledger of the rate per pass
  ///  (`updateRate`). A pass that is owed an update (a signal that was put
  ///  off, a render in flight, a try that failed) has a mark here, BESIDE
  ///  its record and never in it. Without `replace` there is no compare and set
  ///  on a record, so two instances that each read a record, change it and write it back
  ///  whole can undo one another; a mark kept in the record could be taken
  ///  off that way and the update lost with it. Marks are strings the issuer
  ///  makes up, each one of a kind, so adding one and removing another never
  ///  touch the same thing and no order of calls between instances loses
  ///  one. What a store must do:
  ///   - `owe` adds one mark for the pass, and `settleOwed` removes exactly
  ///     the marks it is given (and is not troubled by one that is gone).
  ///     Each is atomic for a mark: no read of a list followed by a write
  ///     of it. Neither goes through `put`, and no `put` changes them.
  ///   - `owedMarks` returns the marks a pass has now, including one whose
  ///     `owe` has just resolved on any instance.
  ///   - `owed` returns every pass that has a mark, with its marks. It MAY
  ///     return more (a mark that was just removed); it must not leave out
  ///     a mark whose `owe` has resolved.
  ///  In SQL this is one table of (key, mark) rows: an insert, a delete, and
  ///  two selects. `memoryStores` has it, and `kvStores` on a key-value
  ///  store with the set operations. A pass store without it cannot be
  ///  given an update to keep, so the issuer keeps no rate on it: every
  ///  signal is rendered and pushed, and `onWarning` says so once.
  owe?(key: string, mark: string): Promise<void>;
  owedMarks?(key: string): Promise<string[]>;
  settleOwed?(key: string, marks: string[]): Promise<void>;
  owed?(): Promise<OwedPass[]>;
  /// OPTIONAL index of every token with a record, used to serve a
  ///  BatchPassUpdate range wider than `maxBatchRange`.
  tokenIds?(): Promise<string[]>;
  /// The accounts currently issued a pass of `tokenId`: those with a record
  ///  whose `lastIssuedTo` is set (a dark pass counts, a retired one does
  ///  not). REQUIRED for the ERC-1155 binding (the issuer refuses to start
  ///  without it) and unused for ERC-721. It is what lets the issuer push a
  ///  PassUpdate to every pass of an id and read the balances of the
  ///  accounts it issued to, with no index of the chain's holders. A store
  ///  MAY return more (accounts whose pass was retired); the issuer skips
  ///  them. It must not return fewer.
  accounts?(tokenId: string): Promise<Address[]>;
}

/// What a link resolves to. Stored under the SHA-256 digest of the token
///  (`linkDigest`), never under the token, so a dump of the link store is a
///  list of hashes. `authorize` never trusts this alone: the pass record's
///  seed must still derive to the presented token, so an orphaned entry (for
///  example from two racing rotations) resolves to nothing.
export interface LinkBinding {
  kind: "action" | "download";
  tokenId: string;
  /// ERC-1155 binding only: the account whose record holds the link.
  account?: Address;
  /// The action name (kind "action") or format key (kind "download").
  name: string;
  generation: number;
  /// Kind "action", for an action with a `subject`: the one thing (a
  ///  proposal, a round, a sitting) this link was minted for. The link acts
  ///  on that thing only and ends with it.
  subject?: string;
}

/// Keyed by link digest (lowercase hex SHA-256 of the token), not by token.
export interface LinkStore {
  get(linkDigest: string): Promise<LinkBinding | null>;
  put(linkDigest: string, binding: LinkBinding): Promise<void>;
  delete(linkDigests: string[]): Promise<void>;
}

export interface IssuerStores {
  nonces: NonceStore;
  passes: PassStore;
  links: LinkStore;
}

export interface MemoryStoreOptions {
  now?: () => number;
  /// Most unconsumed nonces held at once. Past it the oldest are dropped
  ///  (their challenges then fail as nonce_invalid). Default 100000.
  maxNonces?: number;
}

/// Sweep expired entries at most this often, so issuing stays O(1) amortized.
const SWEEP_INTERVAL_MS = 1000;

/// The atomic writes of a store made here belong to its own `put`. A store
///  built on it with another `put` (a spread, an assignment, an object that
///  inherits from it) has no writes that go around that `put`, as it had none
///  before 0.8.0. To keep them, give it `create` and `replace` as well.
function withAtomicWrites(passes: PassStore, atomic: Pick<PassStore, "create" | "replace">): PassStore {
  const own = passes.put;
  for (const [name, value] of Object.entries(atomic)) {
    Object.defineProperty(passes, name, {
      configurable: true,
      enumerable: false,
      get(this: PassStore) {
        return this.put === own ? value : undefined;
      },
      set(this: PassStore, given: unknown) {
        Object.defineProperty(this, name, { value: given, configurable: true, enumerable: true, writable: true });
      },
    });
  }
  return passes;
}

/// In-memory stores for a single process: development, tests, and
///  deployments that run exactly one instance. With more than one instance
///  the nonce store MUST be shared, or a nonce spent on one instance is
///  still live on another; use `kvStores`.
///
///  Anyone can ask the challenge endpoint for a nonce, so issued but never
///  presented nonces are swept once their retention passes, and the store is
///  capped at `maxNonces`. The cap bounds memory, not abuse: rate limit the
///  challenge endpoint (per IP or per address) in front of the issuer, since
///  a flood past the cap evicts honest users' pending challenges.
export function memoryStores(options: MemoryStoreOptions = {}): IssuerStores {
  const now = options.now ?? Date.now;
  const maxNonces = options.maxNonces ?? 100_000;
  const nonces = new Map<string, { record: NonceRecord; evictAt: number }>();
  let lastSweep = now();
  const sweep = () => {
    const t = now();
    if (t - lastSweep < SWEEP_INTERVAL_MS && nonces.size < maxNonces) return;
    lastSweep = t;
    for (const [k, v] of nonces) if (t >= v.evictAt) nonces.delete(k);
    // Still full: drop the oldest (Map iteration is insertion order).
    for (const k of nonces.keys()) {
      if (nonces.size < maxNonces) break;
      nonces.delete(k);
    }
  };
  const passes = new Map<string, PassRecord>();
  const links = new Map<string, LinkBinding>();
  // The owed ledger (`PassStore.owe`): marks by pass key, beside the records.
  const owed = new Map<string, Set<string>>();
  return {
    nonces: {
      async issue(nonce, record, ttlSeconds) {
        sweep();
        nonces.set(nonce, { record: { ...record }, evictAt: now() + ttlSeconds * 1000 });
      },
      async consume(nonce) {
        const entry = nonces.get(nonce);
        if (!entry) return null;
        // Delete before checking eviction so a spent nonce is never revived.
        // Node runs this synchronously, so it cannot interleave with another
        // consume of the same nonce.
        nonces.delete(nonce);
        return now() < entry.evictAt ? entry.record : null;
      },
    },
    passes: withAtomicWrites(
      {
      async get(key) {
        const r = passes.get(key);
        return r ? structuredClone(r) : null;
      },
      async put(record) {
        passes.set(passRecordKey(record), structuredClone(record));
      },
      async tokenIds() {
        return [...new Set([...passes.values()].map((r) => r.tokenId))];
      },
      async owe(key, mark) {
        let marks = owed.get(key);
        if (!marks) owed.set(key, (marks = new Set()));
        marks.add(mark);
      },
      async owedMarks(key) {
        return [...(owed.get(key) ?? [])];
      },
      async settleOwed(key, marks) {
        const held = owed.get(key);
        if (!held) return;
        for (const mark of marks) held.delete(mark);
        if (held.size === 0) owed.delete(key);
      },
      async owed() {
        return [...owed.entries()].map(([key, marks]) => ({ key, marks: [...marks] }));
      },
      async accounts(tokenId) {
        return [...passes.values()].filter((r) => r.tokenId === tokenId && r.account && r.lastIssuedTo !== null).map((r) => r.account!);
      },
      },
      {
        async create(record) {
          const key = passRecordKey(record);
          if (passes.has(key)) return false;
          passes.set(key, structuredClone(record));
          return true;
        },
        async replace(record, read) {
          const key = passRecordKey(record);
          const stored = passes.get(key);
          if (!stored || JSON.stringify(stored) !== JSON.stringify(read)) return false;
          passes.set(key, structuredClone(record));
          return true;
        },
      },
    ),
    links: {
      async get(linkToken) {
        const b = links.get(linkToken);
        return b ? { ...b } : null;
      },
      async put(linkToken, binding) {
        links.set(linkToken, { ...binding });
      },
      async delete(linkTokens) {
        for (const t of linkTokens) links.delete(t);
      },
    },
  };
}

export interface KvSetOptions {
  /// Expire the key after this many seconds.
  ttlSeconds?: number;
  /// Write only when the key does not exist (Redis SET NX).
  onlyIfAbsent?: boolean;
}

/// The minimal key-value surface the issuer needs. Redis, Upstash and
///  Vercel KV provide every method natively; see the README for 10 line
///  shims. `getDel` MUST be atomic (Redis GETDEL, 6.2+): it is what makes a
///  nonce single-use across instances. A store without an atomic read and
///  delete (Cloudflare Workers KV is eventually consistent) MUST NOT back the
///  nonce store; put nonces in a Durable Object or Redis instead.
export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  /// Returns false when `onlyIfAbsent` was set and the key existed.
  set(key: string, value: string, options?: KvSetOptions): Promise<boolean>;
  /// Atomically read and delete. Null when the key does not exist.
  getDel(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
  /// OPTIONAL. Atomically write `value` only where the key holds exactly
  ///  `expected`, and say whether it was written. In Redis a script of one
  ///  line: `if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET',
  ///  KEYS[1], ARGV[2]) return 1 end return 0`. It is what `PassStore.replace`
  ///  is made of.
  compareAndSet?(key: string, expected: string, value: string): Promise<boolean>;
  /// OPTIONAL. Atomically add one to an integer counter, creating it at 1
  ///  with the given expiry (Redis INCR, then EXPIRE on first create), and
  ///  return the new value. `kvRateLimiter` uses it for an exact count
  ///  across instances; without it the limiter reads and writes the counter
  ///  back and may undercount racing attempts.
  incr?(key: string, ttlSeconds: number): Promise<number>;
  /// OPTIONAL, all three or none: an unordered set of strings under a key
  ///  (Redis SADD, SREM, SMEMBERS). Adding and removing must each be atomic,
  ///  and a member that was added is among the members the next read
  ///  returns. `kvStores` keeps two things in sets. The owed ledger of the
  ///  rate per pass (`PassStore.owe`): without the set operations there is
  ///  no ledger, and so no rate (every signal is rendered and pushed, and
  ///  the issuer says so once). And the accounts issued a pass of an
  ///  ERC-1155 id: without them that list is a JSON array that is read and
  ///  written back, which two claims racing each other can get wrong; give
  ///  an ERC-1155 issuer behind more than one instance the set operations.
  setAdd?(key: string, member: string): Promise<void>;
  setRemove?(key: string, member: string): Promise<void>;
  setMembers?(key: string): Promise<string[]>;
}

export interface KvStoresOptions {
  /// The chain the collection lives on. Part of every key.
  chainId: number;
  /// The collection's contract address. Part of every key, lowercased.
  contract: string;
  /// Literal key prefix. Default "erc8426:".
  prefix?: string;
  /// Read through to 0.2.x rows (`${prefix}pass:${tokenId}`) on a miss:
  ///  the record is copied under the scoped key with its links dropped and
  ///  `migratedFrom: "0.2"` set, the old pass row and its link rows are
  ///  deleted, and the issuer supersedes the old serial on first use so the
  ///  installed pass gets the "Links reset, re-add" push. Default true; set
  ///  false once no 0.2.x row can remain.
  legacy?: boolean;
}

/// Build the namespace every key of a collection lives under:
///  `${prefix}${chainId}:${contract}:`, with the contract lowercased so the
///  checksum casing of the configured address never splits one collection
///  into two namespaces.
export function kvKeyNamespace(options: KvStoresOptions): string {
  if (!Number.isSafeInteger(options.chainId) || options.chainId <= 0) throw new Error(`kvStores: chainId must be a positive integer, got ${String(options.chainId)}`);
  if (typeof options.contract !== "string" || !isAddress(options.contract, { strict: false })) {
    throw new Error(`kvStores: contract must be an address, got "${String(options.contract)}"`);
  }
  return `${options.prefix ?? "erc8426:"}${options.chainId}:${getAddress(options.contract).toLowerCase()}:`;
}

/// Build all three stores on a key-value store. Every key carries the chain
///  id and contract address, `${prefix}${chainId}:${contract}:pass:${tokenId}`
///  (and `...:link:${token}`, `...:nonce:${nonce}`), so two collections on one
///  Redis never share a row even when they share token ids, and a collection
///  redeployed on another chain starts clean. `prefix` (default "erc8426:")
///  is a further literal namespace, for example per environment.
///
///  Rows written by 0.2.x live under the old shape `${prefix}pass:${tokenId}`
///  and are not read; see the 0.3.0 changelog for the one-off rekey.
export function kvStores(kv: KeyValueStore, options: KvStoresOptions): IssuerStores {
  const ns = kvKeyNamespace(options);
  const nonceKey = (n: string) => `${ns}nonce:${n}`;
  const passKey = (t: string) => `${ns}pass:${t}`;
  const linkKey = (l: string) => `${ns}link:${l}`;
  // ERC-1155 binding: the accounts currently issued a pass of an id (a
  // record whose `lastIssuedTo` is set; a dark pass counts). An account is
  // added when it is issued to and removed when its pass is retired, so the
  // list is the live passes and not every account that ever claimed.
  //
  // With the store's set operations each change is one atomic call. Without
  // them the list is one JSON array per id, read and written back, and two
  // changes racing each other can lose one: the write is re-read and retried
  // a few times, which narrows that and does not close it. An account
  // missing from the list is still refused by the fresh entitlement read,
  // and is still found when a transfer names it; what it misses is the
  // PassUpdate push and the periodic holdings check.
  const issuedKey = (t: string) => `${ns}issued:${t}`;
  const holdersKey = (t: string) => `${ns}holders:${t}`;
  const hasSets = typeof kv.setAdd === "function" && typeof kv.setRemove === "function" && typeof kv.setMembers === "function";
  const readIssued = async (tokenId: string) => parse<string[]>(await kv.get(issuedKey(tokenId))) ?? [];
  const setIssued = async (tokenId: string, account: string, member: boolean): Promise<void> => {
    if (hasSets) {
      if (member) await kv.setAdd!(holdersKey(tokenId), account);
      else await kv.setRemove!(holdersKey(tokenId), account);
      return;
    }
    for (let attempt = 0; attempt < 4; attempt++) {
      const issued = await readIssued(tokenId);
      if (issued.includes(account) === member) return;
      await kv.set(issuedKey(tokenId), JSON.stringify(member ? [...issued, account] : issued.filter((a) => a !== account)));
    }
  };
  // The owed ledger (`PassStore.owe`), on the store's set operations and
  // only on them: a JSON array that is read and written back is exactly
  // what the ledger exists not to be. A mark is kept twice. Under the
  // pass's own key, which is what an update reads when it takes the pass's
  // turn; and, with the pass's key in front of it, in one set for the whole
  // collection, which is what the sweep reads. Each call here adds or
  // removes one member of a set, so no two calls from any two instances
  // undo one another. Where a call is cut short between the two sets, a
  // mark is left in one of them: in the collection's set alone it costs one
  // more render when the sweep finds it, and under the pass's key alone it
  // goes with that pass's next update. Neither loses an update whose `owe`
  // resolved.
  const OWED_REMOVED_AT_ONCE = 16;
  const owedAllKey = `${ns}owed`;
  const owedKey = (key: string) => `${ns}owed:${key}`;
  // A pass key holds no "|" (a token id in decimal, or that, a colon and an
  // address), so the first one ends it whatever the mark holds.
  const owedMember = (key: string, mark: string) => `${key}|${mark}`;
  // A client that parses JSON on read (@upstash/redis does by default, as
  // does Vercel KV) hands back the object rather than the string we wrote.
  // Accept both, so a shim written either way works.
  const parse = <T>(value: unknown): T | null => {
    if (value === null || value === undefined) return null;
    return (typeof value === "string" ? JSON.parse(value) : value) as T;
  };
  // Some clients send a write again when its reply was lost, and then hear
  // "not written", because it was. It is ours where the row holds what was
  // sent.
  const holds = (raw: unknown, text: string) => raw !== null && raw !== undefined && JSON.stringify(parse<PassRecord>(raw)) === text;
  // ERC-1155: the list of accounts after a write of a record. Two writes of
  // one record land in order and their entries in the list may not: an
  // account that was taken off is put back where it was issued to meanwhile.
  const listed = async (record: PassRecord): Promise<void> => {
    if (!record.account) return;
    const account = record.account.toLowerCase();
    await setIssued(record.tokenId, account, record.lastIssuedTo !== null);
    if (record.lastIssuedTo !== null) return;
    const now = parse<PassRecord>(await kv.get(passKey(passRecordKey(record))));
    if (now && now.lastIssuedTo !== null) await setIssued(record.tokenId, account, true);
  };
  const legacyPrefix = options.prefix ?? "erc8426:";
  const readLegacy = options.legacy !== false;
  // A 0.2.x pass row, moved under the scoped key the first time it is
  // missed there. Its `links` and `downloads` held raw tokens that nothing
  // can resolve under the digest scheme, so they are dropped (and their
  // `${prefix}link:` rows deleted) and the record is marked for the issuer
  // to settle: a new serial, and the old one superseded, so every installed
  // pass learns it was replaced instead of freezing with dead links.
  const migrateLegacy = async (tokenId: string): Promise<PassRecord | null> => {
    const old = parse<PassRecord>(await kv.get(`${legacyPrefix}pass:${tokenId}`));
    if (!old || typeof old !== "object" || typeof old.serial !== "string") return null;
    const migrated: PassRecord = {
      tokenId,
      serial: old.serial,
      generation: typeof old.generation === "number" ? old.generation : 0,
      lastIssuedTo: old.lastIssuedTo ?? null,
      links: {},
      downloads: {},
      updatedAt: typeof old.updatedAt === "number" ? old.updatedAt : 0,
      rotatedAt: typeof old.rotatedAt === "number" ? old.rotatedAt : 0,
      migratedFrom: "0.2",
    };
    // Two instances may move it at once: the first copy is the pass.
    if (!(await kv.set(passKey(tokenId), JSON.stringify(migrated), { onlyIfAbsent: true }))) return parse<PassRecord>(await kv.get(passKey(tokenId)));
    const oldTokens = [...Object.values(old.links ?? {}), ...Object.values(old.downloads ?? {})].filter((t): t is string => typeof t === "string");
    await Promise.all([kv.del(`${legacyPrefix}pass:${tokenId}`), ...oldTokens.map((t) => kv.del(`${legacyPrefix}link:${t}`))]);
    return migrated;
  };
  return {
    nonces: {
      async issue(nonce, record, ttlSeconds) {
        // NX: a nonce collision (never expected at 96 bits) must not
        // overwrite a live record.
        const ok = await kv.set(nonceKey(nonce), JSON.stringify(record), { ttlSeconds, onlyIfAbsent: true });
        if (!ok) throw new Error("nonce collision: refusing to reissue a live nonce");
      },
      async consume(nonce) {
        // One atomic GETDEL: of two concurrent presentations exactly one sees
        // the value. A get followed by a del would let both through.
        return parse<NonceRecord>(await kv.getDel(nonceKey(nonce)));
      },
    },
    passes: withAtomicWrites(
      {
      async get(key) {
        const record = parse<PassRecord>(await kv.get(passKey(key)));
        // 0.2.x rows are ERC-721 rows: a key that names an account has none.
        if (record || !readLegacy || key.includes(":")) return record;
        return migrateLegacy(key);
      },
      async put(record) {
        await kv.set(passKey(passRecordKey(record)), JSON.stringify(record));
        await listed(record);
      },
      ...(hasSets
        ? {
            async owe(key: string, mark: string) {
              await Promise.all([kv.setAdd!(owedAllKey, owedMember(key, mark)), kv.setAdd!(owedKey(key), mark)]);
            },
            async owedMarks(key: string) {
              return (await kv.setMembers!(owedKey(key))).map(String);
            },
            async settleOwed(key: string, marks: string[]) {
              // A few at a time, in the order given: an update that answers
              // a thousand signals of one interval removes two thousand
              // members, and all at once they would be as many requests to
              // the store in one moment.
              for (let at = 0; at < marks.length; at += OWED_REMOVED_AT_ONCE) {
                await Promise.all(
                  marks.slice(at, at + OWED_REMOVED_AT_ONCE).flatMap((mark) => [kv.setRemove!(owedKey(key), mark), kv.setRemove!(owedAllKey, owedMember(key, mark))]),
                );
              }
            },
            async owed() {
              const byKey = new Map<string, string[]>();
              for (const member of (await kv.setMembers!(owedAllKey)).map(String)) {
                const cut = member.indexOf("|");
                if (cut < 0) continue;
                const key = member.slice(0, cut);
                byKey.set(key, [...(byKey.get(key) ?? []), member.slice(cut + 1)]);
              }
              return [...byKey.entries()].map(([key, marks]) => ({ key, marks }));
            },
          }
        : {}),
      async accounts(tokenId) {
        const members = hasSets ? await kv.setMembers!(holdersKey(tokenId)) : await readIssued(tokenId);
        return members.map((a) => getAddress(a));
      },
      },
      {
        // A new record is issued to nobody, so it changes no list of accounts.
        // `get` has moved a 0.2.x row, if there was one, before this is asked.
        async create(record) {
          return kv.set(passKey(passRecordKey(record)), JSON.stringify(record), { onlyIfAbsent: true });
        },
        ...(typeof kv.compareAndSet === "function"
          ? {
              async replace(record: PassRecord, read: PassRecord) {
                const key = passKey(passRecordKey(record));
                const was = JSON.stringify(read);
                const next = JSON.stringify(record);
                const raw: unknown = await kv.get(key);
                if (raw === null || raw === undefined || JSON.stringify(parse<PassRecord>(raw)) !== was) return false;
                let done = await kv.compareAndSet!(key, typeof raw === "string" ? raw : was, next);
                if (!done && typeof raw !== "string") {
                  // A client that parses JSON on read does not say how the row
                  // is written. One that something else wrote (a script, pretty
                  // printed) holds the same record in other bytes and would be
                  // refused for ever: it is written once the way `put` does. That one
                  // write is not atomic: two writers over such a row at the same
                  // moment can both be told it was written (see the changelog of
                  // 0.8.1). Rows this file wrote never come here.
                  const still: unknown = await kv.get(key);
                  if (holds(still, next)) done = true;
                  else {
                    if (!holds(still, was)) return false;
                    await kv.set(key, was);
                    done = await kv.compareAndSet!(key, was, next);
                  }
                }
                if (!done && !holds(await kv.get(key), next)) return false;
                await listed(record);
                return true;
              },
            }
          : {}),
      },
    ),
    links: {
      async get(linkToken) {
        return parse<LinkBinding>(await kv.get(linkKey(linkToken)));
      },
      async put(linkToken, binding) {
        await kv.set(linkKey(linkToken), JSON.stringify(binding));
      },
      async delete(linkTokens) {
        await Promise.all(linkTokens.map((t) => kv.del(linkKey(t))));
      },
    },
  };
}

/// A `KeyValueStore` in process memory with TTLs, for tests and as the
///  reference for what a shim must do.
export function memoryKv(options: { now?: () => number } = {}): KeyValueStore & { size(): number } {
  const now = options.now ?? Date.now;
  const map = new Map<string, { value: string; expiresAt: number | null }>();
  const sets = new Map<string, Set<string>>();
  // Expired keys are dropped on access and by a periodic sweep on write, as
  // Redis expires keys nobody reads again.
  let lastSweep = now();
  const sweep = () => {
    const t = now();
    if (t - lastSweep < SWEEP_INTERVAL_MS) return;
    lastSweep = t;
    for (const [k, e] of map) if (e.expiresAt !== null && t >= e.expiresAt) map.delete(k);
  };
  const live = (key: string) => {
    const e = map.get(key);
    if (!e) return null;
    if (e.expiresAt !== null && now() >= e.expiresAt) {
      map.delete(key);
      return null;
    }
    return e;
  };
  return {
    async get(key) {
      return live(key)?.value ?? null;
    },
    async set(key, value, opts = {}) {
      sweep();
      if (opts.onlyIfAbsent && live(key)) return false;
      map.set(key, { value, expiresAt: opts.ttlSeconds ? now() + opts.ttlSeconds * 1000 : null });
      return true;
    },
    async compareAndSet(key, expected, value) {
      const e = live(key);
      if (!e || e.value !== expected) return false;
      map.set(key, { value, expiresAt: e.expiresAt });
      return true;
    },
    async getDel(key) {
      const e = live(key);
      map.delete(key);
      return e?.value ?? null;
    },
    async del(key) {
      map.delete(key);
    },
    async setAdd(key, member) {
      let set = sets.get(key);
      if (!set) sets.set(key, (set = new Set()));
      set.add(member);
    },
    async setRemove(key, member) {
      sets.get(key)?.delete(member);
    },
    async setMembers(key) {
      return [...(sets.get(key) ?? [])];
    },
    async incr(key, ttlSeconds) {
      sweep();
      const e = live(key);
      const next = (e ? Number(e.value) : 0) + 1;
      map.set(key, { value: String(next), expiresAt: e ? e.expiresAt : now() + ttlSeconds * 1000 });
      return next;
    },
    size() {
      return map.size;
    },
  };
}
