/// Runs once when the server starts (Next.js calls `register` before it
/// takes requests), in every way of running it: `next dev`, `next start`,
/// the standalone server in a container.
///
/// On a long-running host this starts the catch-up timer and the shutdown
/// handling (lib/longRunning.ts). On a host that stops a function with its
/// response (Vercel, or CHAIN_WATCHERS=off with no SYNC_TIMER) it starts
/// nothing, and loads nothing but the two functions that say so.
export async function register(): Promise<void> {
  // The runtime check has to wrap the imports, and not be an early return:
  // Next.js also compiles this file for its edge runtime (always, under
  // `next dev`), and only code inside a branch it can see is never taken
  // is left out of that build. Written as a return, the edge build pulls
  // in the Redis client, finds no `stream` module, and every page of the
  // dev server answers 500.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Never during `next build`.
    if (process.env.NEXT_PHASE === "phase-production-build") return;
    const { isLongRunning, syncTimerSeconds } = await import("./lib/host");
    if (!isLongRunning() && syncTimerSeconds() === 0) return;
    const { startLongRunning } = await import("./lib/longRunning");
    startLongRunning();
  }
}
