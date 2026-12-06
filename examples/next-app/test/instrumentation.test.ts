import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startLongRunning = vi.fn();
vi.mock("../lib/longRunning", () => ({ startLongRunning }));

import { register } from "../instrumentation";

describe("instrumentation.ts: what starts with the server", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    startLongRunning.mockClear();
    for (const k of ["NEXT_RUNTIME", "NEXT_PHASE", "VERCEL", "CHAIN_WATCHERS", "SYNC_TIMER"]) delete process.env[k];
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it("starts the long-running work once the Node server starts", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    await register();
    expect(startLongRunning).toHaveBeenCalledTimes(1);
  });

  it("starts nothing in another runtime", async () => {
    await register();
    process.env.NEXT_RUNTIME = "edge";
    await register();
    expect(startLongRunning).not.toHaveBeenCalled();
  });

  it("starts nothing during a build", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.NEXT_PHASE = "phase-production-build";
    await register();
    expect(startLongRunning).not.toHaveBeenCalled();
  });

  it("starts nothing, and loads nothing more, on a host that does not stay up", async () => {
    process.env.NEXT_RUNTIME = "nodejs";
    process.env.VERCEL = "1";
    await register();
    process.env.VERCEL = "";
    process.env.CHAIN_WATCHERS = "off";
    await register();
    expect(startLongRunning).not.toHaveBeenCalled();
    // The timer asked for by name is reason enough to start.
    process.env.SYNC_TIMER = "65";
    await register();
    expect(startLongRunning).toHaveBeenCalledTimes(1);
  });

  // Next.js also builds this file for its edge runtime (always, under
  // `next dev`), and leaves out only what sits inside a branch it can see
  // is never taken. An early return does not count: with one, the edge
  // build pulls in the Redis client and the whole dev server answers 500.
  // That build cannot be run from here, so the shape is held by its text.
  it("keeps every import inside the Node runtime branch", () => {
    const source = readFileSync(fileURLToPath(new URL("../instrumentation.ts", import.meta.url)), "utf8");
    const code = source
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n");
    const branch = code.indexOf('if (process.env.NEXT_RUNTIME === "nodejs") {');
    expect(branch).toBeGreaterThan(-1);
    const body = code.slice(code.indexOf("export async function register"));
    // Nothing runs before the branch: no return, no import.
    const before = body.slice(body.indexOf("{") + 1, body.indexOf('if (process.env.NEXT_RUNTIME === "nodejs") {'));
    expect(before.trim()).toBe("");
    expect(code.slice(0, branch)).not.toContain("import(");
    expect(code).not.toMatch(/^import /m);
    expect((code.match(/import\(/g) ?? []).length).toBe(2);
  });
});
