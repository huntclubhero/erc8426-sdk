/// What to stop when the process is told to stop (SIGTERM from a container
/// host, Ctrl+C): the timer, the chain watchers. Kept on globalThis so
/// every bundle adds to one list.
type Stop = () => void | Promise<void>;

const g = globalThis as unknown as { __erc8426Shutdown?: { stops: Set<Stop>; done: Promise<void> | null } };
const state = () => (g.__erc8426Shutdown ??= { stops: new Set<Stop>(), done: null });

/// Have `stop` called at shutdown. If shutdown has already begun, it is
/// called now: whatever starts late is stopped late, not left running.
export function onShutdown(stop: Stop): void {
  const s = state();
  if (s.done) void Promise.resolve().then(stop).catch(() => undefined);
  else s.stops.add(stop);
}

export function shuttingDown(): boolean {
  return state().done !== null;
}

/// Run every stop, once. Later calls wait for the first.
export function shutdown(): Promise<void> {
  const s = state();
  s.done ??= Promise.all(
    [...s.stops].map(async (stop) => {
      try {
        await stop();
      } catch (e) {
        console.warn(`[shutdown] ${(e as Error)?.message ?? String(e)}`);
      }
    }),
  ).then(() => undefined);
  return s.done;
}
