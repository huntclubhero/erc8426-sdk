import { getAddress, isAddress, type Address, type Hex } from "viem";

/// Server configuration, read from the environment at request time so one
/// build runs against any chain. `pnpm chain` writes these for local mode;
/// see .env.example for testnet and real wallet mode.
export interface ServerConfig {
  rpcUrl: string;
  chainId: number;
  contract: Address;
  operatorKey: Hex;
  /// Canonical origin of this app. The SIWE domain is its host, so clients
  ///  (which refuse any other domain) can sign the challenges.
  baseUrl: string;
  domain: string;
  deployBlock: bigint;
  /// The in-browser burner wallet and its faucet. Only ever on for anvil.
  devWallet: boolean;
  /// The in-browser burner wallet on a public testnet (BURNER_WALLET=1), so
  ///  visitors without a browser wallet (most phones) can try the flow. The
  ///  anvil faucet stays off; a capped testnet drip pays for transfers.
  burnerWallet: boolean;
  /// Wei the operator drips once to a burner so it can pay for a transfer.
  ///  0 turns the drip off.
  dripWei: bigint;
  mintEnabled: boolean;
  /// Mints per IP per day and in total per day, enforced when a shared store
  ///  is configured.
  mintLimitPerIp: number;
  mintLimitPerDay: number;
  /// Long-lived chain watchers. Off on serverless hosts, where /api/sync
  ///  catches up from the logs instead.
  watchers: boolean;
  /// Seconds between turns of the catch-up the process runs by itself
  ///  (lib/catchUp.ts), or 0 for none. A long-running host needs nothing
  ///  to call /api/sync: on by default wherever the watchers are, since
  ///  that is how a host says it lives on.
  syncTimerSeconds: number;
  networkLabel: string;
  apple: AppleEnv | null;
  google: GoogleEnv | null;
  /// The ERC-1155 edition (working draft of the ERC-1155 binding). Null
  ///  unless EDITION_CONTRACT_ADDRESS is set: the pet flow does not need it.
  edition: EditionEnv | null;
  /// The member pass: a second ERC-1155 id served by an issuer with no
  ///  capability links, so its pass goes dark and comes back. Null unless
  ///  MEMBER_CONTRACT_ADDRESS is set.
  member: EditionEnv | null;
  /// The rental: an ERC-721 key with ERC-4907, rented to visitors for a few
  ///  minutes. Null unless RENTAL_CONTRACT_ADDRESS is set.
  rental: RentalEnv | null;
}

export interface RentalEnv {
  /// A RentalPass deployment owned by the operator, whose passBaseURI is
  ///  NEXT_PUBLIC_BASE_URL + "/rental-pass/".
  contract: Address;
  googleClassSuffix: string;
}

export interface EditionEnv {
  /// An EditionPass deployment whose passBaseURI is
  ///  NEXT_PUBLIC_BASE_URL + "/edition-pass/".
  contract: Address;
  /// The one id this demo serves.
  id: bigint;
  deployBlock: bigint;
  googleClassSuffix: string;
}

export interface AppleEnv {
  passTypeIdentifier: string;
  teamIdentifier: string;
  signerCert: string;
  signerKey: string;
  signerKeyPassphrase: string | undefined;
  wwdr: string;
  apns: boolean;
}

export interface GoogleEnv {
  issuerId: string;
  serviceAccount: { client_email: string; private_key: string };
  classSuffix: string;
}

/// What the browser is told. Never includes a key or credential.
export interface PublicConfig {
  configured: true;
  chainId: number;
  contract: Address;
  baseUrl: string;
  devWallet: boolean;
  burnerWallet: boolean;
  drip: boolean;
  mintEnabled: boolean;
  platforms: string[];
  /// Shown in the header so nobody mistakes the demo for a product.
  networkLabel: string;
  edition: { contract: Address; id: string } | null;
  member: { contract: Address; id: string } | null;
  rental: { contract: Address } | null;
}

export type ConfigResult = { ok: true; config: ServerConfig } | { ok: false; error: string };

export const ANVIL_CHAIN_ID = 31337;

/// PEM from an env var: literal PEM, PEM with escaped newlines (the form most
///  hosting dashboards keep), or base64 of the PEM.
function pem(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (v.includes("-----BEGIN")) return v.replace(/\\n/g, "\n");
  try {
    const decoded = Buffer.from(v, "base64").toString("utf8");
    if (decoded.includes("-----BEGIN")) return decoded;
  } catch {
    // fall through
  }
  return undefined;
}

function appleEnv(env: NodeJS.ProcessEnv): AppleEnv | null {
  const signerCert = pem(env.APPLE_SIGNER_CERT);
  const signerKey = pem(env.APPLE_SIGNER_KEY);
  const wwdr = pem(env.APPLE_WWDR);
  if (!env.APPLE_PASS_TYPE_ID || !env.APPLE_TEAM_ID || !signerCert || !signerKey || !wwdr) return null;
  return {
    passTypeIdentifier: env.APPLE_PASS_TYPE_ID,
    teamIdentifier: env.APPLE_TEAM_ID,
    signerCert,
    signerKey,
    signerKeyPassphrase: env.APPLE_SIGNER_KEY_PASSPHRASE || undefined,
    wwdr,
    apns: env.APPLE_APNS === "1",
  };
}

function googleEnv(env: NodeJS.ProcessEnv): GoogleEnv | null {
  if (!env.GOOGLE_ISSUER_ID || !env.GOOGLE_SERVICE_ACCOUNT_JSON) return null;
  try {
    const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON.trim();
    const json = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
    if (typeof json.client_email !== "string" || typeof json.private_key !== "string") return null;
    return {
      issuerId: env.GOOGLE_ISSUER_ID,
      serviceAccount: { client_email: json.client_email, private_key: json.private_key },
      classSuffix: env.GOOGLE_CLASS_SUFFIX || "erc8426_petpass_example",
    };
  } catch {
    return null;
  }
}

/// The optional edition. A bad value here switches the edition off with a
/// warning and never takes the pet flow down with it. An edition at the pet
/// contract's own address is refused: the two issuers would share every
/// record, nonce and cursor.
function editionEnv(env: NodeJS.ProcessEnv): EditionEnv | null {
  const address = env.EDITION_CONTRACT_ADDRESS;
  if (!address) return null;
  const off = (why: string) => {
    console.warn(`[config] edition disabled: ${why}`);
    return null;
  };
  if (!isAddress(address)) return off("EDITION_CONTRACT_ADDRESS is not an address");
  if (env.CONTRACT_ADDRESS && address.toLowerCase() === env.CONTRACT_ADDRESS.toLowerCase()) return off("EDITION_CONTRACT_ADDRESS is the pet contract");
  if (env.EDITION_ID && !/^\d+$/.test(env.EDITION_ID)) return off("EDITION_ID must be a decimal id");
  if (env.EDITION_DEPLOY_BLOCK && !/^\d+$/.test(env.EDITION_DEPLOY_BLOCK)) return off("EDITION_DEPLOY_BLOCK must be a block number");
  return {
    contract: getAddress(address),
    id: BigInt(env.EDITION_ID || "1"),
    deployBlock: BigInt(env.EDITION_DEPLOY_BLOCK || "0"),
    googleClassSuffix: env.GOOGLE_EDITION_CLASS_SUFFIX || "erc8426_edition_example",
  };
}

/// The optional member pass (an EditionPass deployment whose passBaseURI is
/// NEXT_PUBLIC_BASE_URL + "/member-pass/"). Off with a warning on a bad
/// value, and refused at the address of either other issuer.
function memberEnv(env: NodeJS.ProcessEnv): EditionEnv | null {
  const address = env.MEMBER_CONTRACT_ADDRESS;
  if (!address) return null;
  const off = (why: string) => {
    console.warn(`[config] member pass disabled: ${why}`);
    return null;
  };
  if (!isAddress(address)) return off("MEMBER_CONTRACT_ADDRESS is not an address");
  for (const other of [env.CONTRACT_ADDRESS, env.EDITION_CONTRACT_ADDRESS]) {
    if (other && address.toLowerCase() === other.toLowerCase()) return off("MEMBER_CONTRACT_ADDRESS is another issuer's contract");
  }
  if (env.MEMBER_ID && !/^\d+$/.test(env.MEMBER_ID)) return off("MEMBER_ID must be a decimal id");
  return {
    contract: getAddress(address),
    id: BigInt(env.MEMBER_ID || "1"),
    deployBlock: 0n,
    googleClassSuffix: env.GOOGLE_MEMBER_CLASS_SUFFIX || "erc8426_member_example",
  };
}

/// The optional rental. Off with a warning on a bad value, and refused at
/// the address of any other issuer.
function rentalEnv(env: NodeJS.ProcessEnv): RentalEnv | null {
  const address = env.RENTAL_CONTRACT_ADDRESS;
  if (!address) return null;
  const off = (why: string) => {
    console.warn(`[config] rental disabled: ${why}`);
    return null;
  };
  if (!isAddress(address)) return off("RENTAL_CONTRACT_ADDRESS is not an address");
  for (const other of [env.CONTRACT_ADDRESS, env.EDITION_CONTRACT_ADDRESS, env.MEMBER_CONTRACT_ADDRESS]) {
    if (other && address.toLowerCase() === other.toLowerCase()) return off("RENTAL_CONTRACT_ADDRESS is another issuer's contract");
  }
  return { contract: getAddress(address), googleClassSuffix: env.GOOGLE_RENTAL_CLASS_SUFFIX || "erc8426_rental_example" };
}

function positiveInt(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

/// Is this a host whose process lives on between requests? CHAIN_WATCHERS
/// says so either way; unset, every host but Vercel is taken for one.
export function isLongRunning(env: Record<string, string | undefined> = process.env): boolean {
  return env.CHAIN_WATCHERS ? env.CHAIN_WATCHERS !== "off" : !env.VERCEL;
}

export const SYNC_TIMER_DEFAULT_SECONDS = 60;
export const SYNC_TIMER_MIN_SECONDS = 5;

/// SYNC_TIMER: "off" (or 0) for no timer, a number of seconds for one, and
/// unset for the default: every 60 seconds where the watchers are on, none
/// where they are off. Set a number together with CHAIN_WATCHERS=off to
/// have the timer without the watchers.
export function syncTimerSeconds(env: Record<string, string | undefined> = process.env): number {
  const v = env.SYNC_TIMER?.trim().toLowerCase();
  if (!v) return isLongRunning(env) ? SYNC_TIMER_DEFAULT_SECONDS : 0;
  if (v === "off" || v === "0") return 0;
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) return isLongRunning(env) ? SYNC_TIMER_DEFAULT_SECONDS : 0;
  return Math.max(n, SYNC_TIMER_MIN_SECONDS);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ConfigResult {
  const missing = ["RPC_URL", "CHAIN_ID", "CONTRACT_ADDRESS", "OPERATOR_PRIVATE_KEY"].filter((k) => !env[k]);
  if (missing.length > 0) {
    return { ok: false, error: `Missing ${missing.join(", ")}. Run \`pnpm chain\` for local mode, or see .env.example.` };
  }
  const chainId = Number(env.CHAIN_ID);
  if (!Number.isSafeInteger(chainId) || chainId <= 0) return { ok: false, error: "CHAIN_ID must be a positive integer" };
  if (!isAddress(env.CONTRACT_ADDRESS!)) return { ok: false, error: "CONTRACT_ADDRESS is not an address" };
  if (!/^0x[0-9a-fA-F]{64}$/.test(env.OPERATOR_PRIVATE_KEY!)) return { ok: false, error: "OPERATOR_PRIVATE_KEY is not a 32-byte hex key" };

  const baseUrl = (env.NEXT_PUBLIC_BASE_URL || "http://localhost:3000").replace(/\/+$/, "");
  let domain: string;
  try {
    domain = new URL(baseUrl).host;
  } catch {
    return { ok: false, error: "NEXT_PUBLIC_BASE_URL is not a URL" };
  }

  return {
    ok: true,
    config: {
      rpcUrl: env.RPC_URL!,
      chainId,
      contract: getAddress(env.CONTRACT_ADDRESS!),
      operatorKey: env.OPERATOR_PRIVATE_KEY as Hex,
      baseUrl,
      domain,
      deployBlock: BigInt(/^\d+$/.test(env.DEPLOY_BLOCK ?? "") ? env.DEPLOY_BLOCK! : "0"),
      // Belt and braces: the flag AND an anvil chain id, so a testnet deploy
      // with a copied .env never exposes a faucet.
      devWallet: env.DEV_WALLET === "1" && chainId === ANVIL_CHAIN_ID,
      burnerWallet: env.BURNER_WALLET === "1" || (env.DEV_WALLET === "1" && chainId === ANVIL_CHAIN_ID),
      dripWei: chainId === ANVIL_CHAIN_ID ? 0n : BigInt(/^\d+$/.test(env.DRIP_WEI ?? "") ? env.DRIP_WEI! : "0"),
      mintEnabled: env.MINT_API !== "off",
      mintLimitPerIp: positiveInt(env.MINT_LIMIT_PER_IP, 5),
      mintLimitPerDay: positiveInt(env.MINT_LIMIT_PER_DAY, 500),
      watchers: isLongRunning(env),
      syncTimerSeconds: syncTimerSeconds(env),
      networkLabel: env.NETWORK_LABEL || (chainId === ANVIL_CHAIN_ID ? "Local chain" : `Testnet ${chainId}`),
      apple: appleEnv(env),
      google: googleEnv(env),
      edition: editionEnv(env),
      member: memberEnv(env),
      rental: rentalEnv(env),
    },
  };
}

export function publicConfig(config: ServerConfig): PublicConfig {
  return {
    configured: true,
    chainId: config.chainId,
    contract: config.contract,
    baseUrl: config.baseUrl,
    devWallet: config.devWallet,
    burnerWallet: config.burnerWallet,
    drip: config.dripWei > 0n,
    mintEnabled: config.mintEnabled,
    networkLabel: config.networkLabel,
    platforms: [...(config.apple ? ["apple"] : []), ...(config.google ? ["google"] : [])],
    edition: config.edition ? { contract: config.edition.contract, id: config.edition.id.toString() } : null,
    member: config.member ? { contract: config.member.contract, id: config.member.id.toString() } : null,
    rental: config.rental ? { contract: config.rental.contract } : null,
  };
}
