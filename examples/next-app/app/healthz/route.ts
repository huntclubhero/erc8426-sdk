import { health } from "@/lib/health";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Readiness, for a load balancer: 200 when the app is configured and its
/// store answers, 503 when not. Cheap, and never a chain call. See
/// lib/health.ts, and /livez for the check that does not depend on the store.
export async function GET(): Promise<Response> {
  const result = await health();
  return Response.json(result, { status: result.ok ? 200 : 503, headers: { "cache-control": "no-store" } });
}
