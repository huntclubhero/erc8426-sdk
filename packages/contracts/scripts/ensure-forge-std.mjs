// SPDX-License-Identifier: MIT
// forge-std is not vendored and not a git submodule: packages/contracts/lib/
// is gitignored. The Foundry tests and the deploy script import it, so on a
// fresh clone `forge test` fails with "forge-std/Test.sol not found". This
// puts the pinned version in place when it is missing and does nothing when
// it is there. `pnpm test:contracts` runs it first. CI clones the same tag.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const FORGE_STD_TAG = "v1.16.2";
export const FORGE_STD_REPO = "https://github.com/foundry-rs/forge-std";

/// Clone forge-std into `<contractsDir>/lib/forge-std` unless it is there.
/// Returns "present" or "cloned". Throws when the clone fails.
export function ensureForgeStd(contractsDir) {
  const target = join(contractsDir, "lib", "forge-std");
  if (existsSync(join(target, "src", "Test.sol"))) return "present";
  if (existsSync(target)) {
    throw new Error(`${target} exists but holds no src/Test.sol: remove it and run again`);
  }
  mkdirSync(join(contractsDir, "lib"), { recursive: true });
  execFileSync("git", ["clone", "--depth", "1", "--branch", FORGE_STD_TAG, FORGE_STD_REPO, target], { stdio: "inherit" });
  if (!existsSync(join(target, "src", "Test.sol"))) throw new Error(`cloned ${FORGE_STD_REPO} but ${target}/src/Test.sol is missing`);
  return "cloned";
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const contractsDir = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "..");
  try {
    const did = ensureForgeStd(contractsDir);
    if (did === "cloned") console.log(`forge-std ${FORGE_STD_TAG} cloned into ${join(contractsDir, "lib", "forge-std")}`);
  } catch (error) {
    console.error(`could not put forge-std in place: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`run by hand: git clone --depth 1 --branch ${FORGE_STD_TAG} ${FORGE_STD_REPO} packages/contracts/lib/forge-std`);
    process.exit(1);
  }
}
