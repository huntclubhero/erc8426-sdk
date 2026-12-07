# The viem floor check

Every `@erc8426` package declares viem as a peer with a range (today `^2.21.0`). The repository is developed and tested against a much newer viem, so a change can pass every test and still break beside the oldest version the range admits: an import that does not exist there, or a viem error of another shape. Both happened on 2026-12-07.

This folder installs exactly that oldest version, beside nothing else, and proves that the packages work there. It is not part of the pnpm workspace (`pnpm-workspace.yaml` lists `packages/*` and `examples/*` only), so the newer viem of the workspace is never in reach of what runs here.

## Run it

```
pnpm build
node tests/viem-floor/run.mjs
```

It needs Node 22 or newer, `npm` on the PATH and the network on the first run (it runs `npm install` here when `node_modules/viem` is missing or is not the pinned version), a current build of `packages/core`, `packages/issuer` and `packages/client` (`pnpm build`; a build older than `src` is refused), and anvil from Foundry at `~/.foundry/bin` for the last step. `forge` is not needed and nothing under `packages/contracts/out` is read.

It prints one line for each check and ends with `viem floor <version>: N checks passed`. It stops at the first failure and exits with code 1.

## What it proves, in order

1. Every package under `packages/` that declares viem starts its range at the same version, and `package.json` here pins exactly that version.
2. That version is what is installed here.
3. Every value import from `viem` and its sub paths, in the `src` of every package, exists in that version.
4. The built core, issuer and client load beside it, with the exports an integrator uses.
5. They behave beside it, on a real anvil this script starts and stops: the deployless forwarder (what the node returns begins with the marker that proves the call ran), the rule that no URL a contract names is ever fetched, the signature verifier, `erc6551Controller` through a client with `call` and through one with `readContract` only, and `publicClientChainReader.ownerOf`. A provider's internal error (code -32603) must be a failed read on each of them, and a real revert must be an answer.
6. A revert as other node families word it (geth, Kaia, Hedera, Rootstock, Frontier chains, a revert inside an HTTP 500 answer; each wording copied from a live node) is read as the chain's answer, and what a provider or a gateway answers when the call was not served (a rate limit or an error page that only quotes the revert phrase, an internal error, a missing block, HTTP 429, and a result of `null` or `0x` at a numbered block from a node that never ran the call) never is. The script's own provider, in front of anvil, produces each of them.

A line that starts with `KNOWN GAP` is a shape one route does not yet read as it should. It is printed and not counted, and the run fails on the day it starts to hold, so that its `gap` mark in `run.mjs` is removed and the shape is checked from then on. Today there are three, all through a client with `readContract` only: an internal error that carries hex data (viem at the floor keeps too little of the node's answer to tell it from a revert), and the two results a node never computed (only the forwarder, which needs `call`, can prove that it ran).

Without anvil, steps 5 and 6 are skipped with a loud `SKIPPED` line and the exit code stays 0. Set `VIEM_FLOOR_REQUIRE_ANVIL=1` (do that in CI) to make a missing anvil a failure.

## Changing the floor

Raise the range in every package's `package.json` and the pin in `package.json` here in the same change. The first check fails until they agree.

## No lockfile

`package-lock.json` is ignored and `run.mjs` tells npm not to write one. The single dependency is pinned exactly, and what it pulls in is resolved fresh on every install, as it is for someone who installs the packages beside that viem. A lockfile would pin those to the day it was written and hide a break that a new install would meet.
