/// Runs once when the server starts (Next.js calls `register` before it
/// takes requests), in every way of running it: `next dev`, `next start`,
/// the standalone server in a container. Never during `next build`.
///
/// On a long-running host this starts the catch-up timer and the shutdown
/// handling (lib/longRunning.ts). On a host that stops a function with its
/// response (Vercel, or CHAIN_WATCHERS=off with no SYNC_TIMER) it starts
/// nothing, and loads nothing but the two functions that say so.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  const { isLongRunning, syncTimerSeconds } = await import("./lib/host");
  if (!isLongRunning() && syncTimerSeconds() === 0) return;
  const { startLongRunning } = await import("./lib/longRunning");
  startLongRunning();
}
