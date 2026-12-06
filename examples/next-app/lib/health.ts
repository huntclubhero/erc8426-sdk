import { loadConfig } from "./config";
import type { Env, StoreClient } from "./store";
import { storeFromEnv } from "./storeFromEnv";

/// Is this instance fit to take requests? What a load balancer asks, so it
/// is cheap: the settings are read (no I/O) and the store is pinged. No
/// chain call, ever: an RPC that is slow must not take the app out of
/// rotation, and authorization reads the chain per request anyway.
///
///  - /healthz (this): 200 when the app is configured (its link secret
///    included, where the issuers require one) and its store answers; 503
///    when not. Point the load balancer here.
///  - /livez: 200 whenever the process can answer at all. It does not look
///    at the store, so a store outage does not get the process restarted
///    (a restart does not bring a store back). Point the container's own
///    health check here.
export interface Health {
  ok: boolean;
  /// "memory" when no store is configured: a single process keeps its own.
  store: "redis" | "upstash" | "memory";
  /// Why not, as a code. The details go to the log, not to the caller: the
  ///  route is public.
  error?: "not_configured" | "store_misconfigured" | "store_unavailable";
}

/// How long the store gets to answer a health check.
const PING_BUDGET_MS = 2_000;
/// An answer is reused for this long, so the route costs the store one
/// command every two seconds at most, however often it is asked.
const REUSE_MS = 2_000;

const g = globalThis as unknown as { __erc8426Health?: { at: number; result: Promise<Health> } };

/// Why the issuers would refuse ISSUER_LINK_SECRET, or null when they take
/// it. @erc8426/issuer refuses a secret under 32 bytes anywhere, and no
/// secret at all in production (NODE_ENV=production, which the container
/// sets). Every page would then answer 500, so the instance is not ready.
function linkSecretRefused(env: Env): string | null {
  const secret = env.ISSUER_LINK_SECRET;
  if (!secret) return env.NODE_ENV === "production" ? "ISSUER_LINK_SECRET is not set, and the issuers refuse to start in production without it." : null;
  const bytes = new TextEncoder().encode(secret).byteLength;
  return bytes < 32 ? `ISSUER_LINK_SECRET is ${bytes} bytes; the issuers need at least 32.` : null;
}

/// A load balancer asks every few seconds: a reason is logged once.
const warned = new Set<string>();
function warnOnce(line: string): void {
  if (warned.has(line)) return;
  warned.add(line);
  console.warn(line);
}

async function check(env: Env, store: () => StoreClient | null): Promise<Health> {
  let client: StoreClient | null;
  try {
    client = store();
  } catch (e) {
    console.warn(`[health] ${(e as Error).message}`);
    return { ok: false, store: "memory", error: "store_misconfigured" };
  }
  const kind = client?.kind ?? "memory";
  if (!loadConfig(env as NodeJS.ProcessEnv).ok) return { ok: false, store: kind, error: "not_configured" };
  const refused = linkSecretRefused(env);
  if (refused) {
    warnOnce(`[health] ${refused}`);
    return { ok: false, store: kind, error: "not_configured" };
  }
  if (!client) return { ok: true, store: kind };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ping = client.ping();
    ping.catch(() => undefined);
    await Promise.race([
      ping,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${PING_BUDGET_MS} ms`)), PING_BUDGET_MS);
      }),
    ]);
    return { ok: true, store: kind };
  } catch (e) {
    console.warn(`[health] store: ${(e as Error).message}`);
    return { ok: false, store: kind, error: "store_unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

export function health(env: Env = process.env, store: () => StoreClient | null = () => storeFromEnv(env)): Promise<Health> {
  const held = g.__erc8426Health;
  if (held && Date.now() - held.at < REUSE_MS) return held.result;
  const result = check(env, store);
  g.__erc8426Health = { at: Date.now(), result };
  return result;
}

/// Forget the reused answer. For tests.
export function forgetHealth(): void {
  g.__erc8426Health = undefined;
}
