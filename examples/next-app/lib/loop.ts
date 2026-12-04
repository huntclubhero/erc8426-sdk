/// A task run again and again by a timer, for as long as the process lives.
///
///  - One turn at a time. The next turn is timed from the end of the last,
///    so a slow turn puts the next one off and two never overlap.
///  - A turn that throws is reported and the loop goes on: nothing here
///    rejects with nobody listening, so a failure cannot end the process.
///  - The timer does not keep the process alive by itself.
///  - `stop()` is final. No turn starts after it, and it resolves when the
///    turn in flight has ended (or `graceMs` has passed, whichever is first).
export interface Loop {
  stop(graceMs?: number): Promise<void>;
  /// Turns that have ended, whether they threw or not.
  readonly turns: number;
  /// Whether a turn is in flight now.
  readonly busy: boolean;
  readonly stopped: boolean;
}

export interface LoopOptions {
  task(): Promise<unknown> | unknown;
  /// Milliseconds from the end of one turn to the start of the next.
  everyMs: number;
  /// Milliseconds before the first turn. Default `everyMs`.
  firstAfterMs?: number;
  /// Told of a turn that threw. Default console.warn.
  onError?(error: unknown): void;
}

export function startLoop(options: LoopOptions): Loop {
  const onError = options.onError ?? ((e: unknown) => console.warn(`[loop] ${(e as Error)?.message ?? String(e)}`));
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  let turns = 0;

  const schedule = (ms: number) => {
    timer = setTimeout(turn, ms);
    timer.unref?.();
  };
  const turn = () => {
    timer = undefined;
    if (stopped || inFlight) return;
    // Never rejects: what the task throws ends here.
    const run = (async () => {
      try {
        await options.task();
      } catch (e) {
        try {
          onError(e);
        } catch {
          // A reporter that throws is not allowed to stop the loop either.
        }
      }
    })();
    inFlight = run;
    // In a later tick, so a task that ends at once still finds `inFlight`
    // set before it is cleared.
    void run.then(() => {
      turns += 1;
      inFlight = null;
      if (!stopped) schedule(options.everyMs);
    });
  };
  schedule(options.firstAfterMs ?? options.everyMs);

  return {
    async stop(graceMs = 10_000) {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
      const running = inFlight;
      if (!running) return;
      let grace: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        running,
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, graceMs);
          grace.unref?.();
        }),
      ]);
      if (grace) clearTimeout(grace);
    },
    get turns() {
      return turns;
    },
    get busy() {
      return inFlight !== null;
    },
    get stopped() {
      return stopped;
    },
  };
}
