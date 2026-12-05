import { callerAddress, proxyTrustFromEnv } from "./caller";
import { underLimit } from "./kv";
import type { Runtime } from "./server";

/// The caller's address as the proxy in front reports it (lib/caller.ts),
/// or "unknown" where no proxy is believed. Only used to bucket rate limits.
export function clientIp(request: Request): string {
  return callerAddress(request, proxyTrustFromEnv()) ?? "unknown";
}

/// Daily caps for routes that spend the operator's gas. Without a shared
/// store (local mode) there is nothing to count against, so they pass.
export async function allowSpend(rt: Runtime, route: string, request: Request, perIp: number, perDay: number): Promise<boolean> {
  if (!rt.redis) return true;
  const day = 24 * 3600;
  const ip = clientIp(request);
  if (!(await underLimit(rt.redis, `${rt.prefix}limit:${route}:ip:${ip}`, perIp, day))) return false;
  return underLimit(rt.redis, `${rt.prefix}limit:${route}:all`, perDay, day);
}
