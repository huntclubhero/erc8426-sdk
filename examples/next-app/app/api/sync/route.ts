import { after } from "next/server";

import { getEditionRuntime } from "@/lib/edition";
import { getMemberRuntime } from "@/lib/member";
import { getRentalRuntime } from "@/lib/rental";
import { getRuntime, json } from "@/lib/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// The sweeps run before the response and `updatesSettled` after it, all
// within this limit. `updatesSettled` waits an interval at most, then for
// one try at each update this call put off: a read, a render and a push,
// each given up at `updateRate.timeoutSeconds` (30 by default). A function
// stopped at the limit in the middle of an update loses nothing: the update
// stays owed, its turn runs out (95 s by default) and the next sweep makes
// it. Raise this where the plan allows, or lower `timeoutSeconds`, to have
// it made in this call.
export const maxDuration = 60;

/// Serverless stand-in for the chain watchers: applies Transfer and
/// PassUpdate logs since the last call (rotation on transfer, pushes on
/// update). Idempotent and throttled to once a minute across instances, so a
/// cron, the app itself and a curious visitor can all call it. Authorization never depends on it: every
/// request reads the owner fresh.
async function handle(): Promise<Response> {
  const rt = await getRuntime().catch((e: Error) => e);
  if (rt instanceof Error) return json({ error: "internal_error", message: rt.message }, { status: 500 });
  const result = await rt.sync();
  // The sweep a cron wants, for every issuer the app runs (the pet, and the
  // edition, member and rental passes where they are configured): the owed
  // updates that are due are made now, whichever instance left them. What
  // this call put off is waited for after the response.
  const others = await Promise.all([getEditionRuntime(), getMemberRuntime(), getRentalRuntime()].map((runtime) => runtime.catch(() => null)));
  const issuers = [rt.issuer, ...others.flatMap((other) => (other ? [other.issuer] : []))];
  const sweeps = await Promise.all(
    issuers.map((issuer) =>
      issuer.sendOwed().catch((e: Error) => {
        console.warn(`[owed updates] ${e.message}`);
        return undefined;
      }),
    ),
  );
  const swept = sweeps.flatMap((sweep) => (sweep ? [sweep] : []));
  const owed = swept.length === 0 ? undefined : { made: swept.reduce((n, sweep) => n + sweep.made, 0), left: swept.reduce((n, sweep) => n + sweep.left, 0) };
  after(() => Promise.all(issuers.map((issuer) => issuer.updatesSettled())));
  // The member pass has no logs to apply: its catch-up is the read over the
  // accounts it issued to, under its own once a minute lease.
  const member = await getMemberRuntime()
    .then((m) => (m ? m.sync() : undefined))
    .then((s) => (s ? { checked: s.checked, dark: s.dark.length, revived: s.revived.length } : s))
    .catch((e: Error) => {
      console.warn(`[member sync] ${e.message}`);
      return undefined;
    });
  return json({
    ...(result ?? { skipped: "synced within the last minute" }),
    ...(owed === undefined ? {} : { owed }),
    ...(member === undefined ? {} : { member: member ?? "checked within the last minute" }),
  });
}

export { handle as GET, handle as POST };
