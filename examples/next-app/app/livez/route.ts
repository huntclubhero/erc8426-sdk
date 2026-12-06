export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/// Liveness: the process answers. Nothing else is looked at (this file
/// imports nothing), so a store or chain outage does not get the process
/// restarted. /healthz is the check that looks at the store.
export function GET(): Response {
  return Response.json({ ok: true }, { headers: { "cache-control": "no-store" } });
}
