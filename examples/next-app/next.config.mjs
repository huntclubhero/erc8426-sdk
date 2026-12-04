import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  // A self-contained server (.next/standalone) for a container, only when
  // the build asks for it: NEXT_OUTPUT=standalone. Every other build,
  // `next start` and a Vercel build included, is what it was. It is not on
  // for all because it copies the traced node_modules on every build, with
  // symlinks under pnpm, which Windows refuses without Developer Mode.
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" } : {}),
  // Inside the monorepo, trace files from its root, where the workspace
  // packages live. A standalone copy (packages from npm) traces from here.
  outputFileTracingRoot: existsSync(join(here, "../../pnpm-workspace.yaml")) ? join(here, "../..") : here,
  // passkit-generator reads its own files at runtime, so it stays a plain
  // Node require instead of being bundled. The Redis protocol client stays
  // one too: one copy for the whole server, so one connection.
  serverExternalPackages: ["passkit-generator", "@redis/client"],
  // The monorepo has no ESLint config; type checking still runs on build.
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
