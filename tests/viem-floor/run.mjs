// The viem floor check.
//
// Every @erc8426 package declares viem as a peer with a range (today
// ^2.21.0). The repository itself is developed and tested against a much
// newer viem, so code written against the newer one can pass every test and
// still fail beside the oldest version the range admits: an import that
// does not exist there, or an error object of another shape.
//
// This script installs exactly that oldest version in this folder, beside
// nothing else, and proves five things in order (it stops at the first
// failure and exits non zero):
//   (b) every package declares the same floor, and this folder pins it;
//   (a) that version is what is installed here (npm install when it is not);
//   (c) every VALUE import from "viem" in every package's src exists there;
//   (d) the BUILT core, issuer and client load beside it;
//   (e) they behave beside it, on a real anvil this script starts and stops.
//
// Plain Node, no dependency but viem and the Node built ins. Run it with
//   node tests/viem-floor/run.mjs
// after `pnpm build`. See README.md.

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const here = realpathSync(dirname(fileURLToPath(import.meta.url)));
const repo = join(here, "..", "..");
const started = Date.now();
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const shown = (path) => relative(repo, path).split("\\").join("/");

class Failure extends Error {}
let passed = 0;
function ok(text) {
  passed += 1;
  console.log(`ok ${String(passed).padStart(3)}  ${text}`);
}
function fail(text) {
  throw new Failure(text);
}
/// One check: `text` says what must be true. On failure `detail` says what
///  was found instead.
function check(condition, text, detail) {
  if (condition) ok(text);
  else fail(detail === undefined ? `not true: ${text}` : `not true: ${text}
  found: ${detail}`);
}
/// What a promise did: its value, or the error it threw.
async function outcome(run) {
  try {
    return { value: await run() };
  } catch (error) {
    return { error };
  }
}
const cleanups = [];

// (b) the floor the packages declare, and the pin of this folder

function floorOf(range, where) {
  const match = /^(?:\^|~|>=\s*)?(\d+\.\d+\.\d+)$/.exec(String(range).trim());
  if (!match) fail(`${where} declares viem "${range}": a floor can be read only from ^x.y.z, ~x.y.z, >=x.y.z or x.y.z`);
  return match[1];
}

function packageDirs() {
  const root = join(repo, "packages");
  return readdirSync(root)
    .map((name) => join(root, name))
    .filter((dir) => existsSync(join(dir, "package.json")));
}

function declaredFloor() {
  const floors = new Map();
  for (const dir of packageDirs()) {
    const manifest = readJson(join(dir, "package.json"));
    const range = manifest.peerDependencies?.viem ?? manifest.dependencies?.viem;
    if (range === undefined) continue;
    floors.set(shown(dir), floorOf(range, `${shown(dir)}/package.json`));
  }
  if (floors.size === 0) fail("no package under packages/ declares viem");
  const distinct = [...new Set(floors.values())];
  check(distinct.length === 1, `the ${floors.size} packages that declare viem all start their range at ${distinct[0]}`, [...floors].map(([dir, floor]) => `${dir} ${floor}`).join(", "));
  return { floor: distinct[0], declaring: new Set(floors.keys()) };
}

function pinOfThisFolder() {
  const manifest = readJson(join(here, "package.json"));
  const names = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {}), ...Object.keys(manifest.peerDependencies ?? {})];
  if (names.length !== 1 || names[0] !== "viem") fail(`tests/viem-floor/package.json must depend on viem and nothing else, and it lists: ${names.join(", ") || "nothing"}`);
  const pin = String(manifest.dependencies.viem);
  if (!/^\d+\.\d+\.\d+$/.test(pin)) fail(`tests/viem-floor/package.json must pin viem to one exact version, and it says "${pin}"`);
  return pin;
}

// (a) the pinned version, installed here

function installedViem() {
  const manifest = join(here, "node_modules", "viem", "package.json");
  return existsSync(manifest) ? readJson(manifest).version : null;
}

function install(pin) {
  const before = installedViem();
  if (before !== pin) {
    console.log(`     viem here is ${before ?? "not installed"}, the pin is ${pin}: npm install in tests/viem-floor`);
    // No lockfile: the one dependency is pinned exactly, and what it pulls in
    // is resolved fresh, as it is for someone who installs the packages.
    const env = { ...process.env, npm_config_audit: "false", npm_config_fund: "false", npm_config_package_lock: "false" };
    const result = spawnSync("npm install", { cwd: here, shell: true, stdio: ["ignore", "inherit", "inherit"], env });
    if (result.status !== 0) fail(`npm install failed in tests/viem-floor (exit ${result.status})`);
  }
  check(installedViem() === pin, `viem ${pin} is installed in tests/viem-floor/node_modules`, `found ${installedViem()}`);
  const resolved = realpathSync(fileURLToPath(import.meta.resolve("viem")));
  check(resolved.startsWith(join(here, "node_modules", "viem")), `"viem" resolves to that copy from here`, resolved);
}

// (c) every value import from viem exists at the floor

function sourceFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(path);
  }
  return out;
}

function withoutComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

const SPEC = `["'](viem(?:\\/[^"']+)?)["']`;

/// The value names a source text takes from viem, as [specifier, name].
///  `*` stands for "the module itself" (a namespace or dynamic import).
function valueImports(text) {
  const found = [];
  const source = withoutComments(text);
  const names = (list, spec) => {
    for (const part of list.split(",")) {
      const item = part.trim();
      if (!item || item.startsWith("type ")) continue;
      found.push([spec, item.split(/\s+as\s+/)[0].trim()]);
    }
  };
  // import { a, type B, c as d } from "viem"; export { a } from "viem"
  for (const m of source.matchAll(new RegExp(`\\b(?:import|export)\\s+(type\\s+)?\\{([^}]*)\\}\\s*from\\s*${SPEC}`, "g"))) {
    if (!m[1]) names(m[2], m[3]);
  }
  // import viem from "viem"; import viem, { a } from "viem"
  for (const m of source.matchAll(new RegExp(`\\bimport\\s+([A-Za-z_$][\\w$]*)\\s*(?:,\\s*\\{([^}]*)\\})?\\s*from\\s*${SPEC}`, "g"))) {
    if (m[1] === "type") continue;
    found.push([m[3], "default"]);
    if (m[2]) names(m[2], m[3]);
  }
  // import * as viem from "viem": every member used through the namespace
  for (const m of source.matchAll(new RegExp(`\\bimport\\s+(type\\s+)?\\*\\s+as\\s+([A-Za-z_$][\\w$]*)\\s+from\\s*${SPEC}`, "g"))) {
    if (m[1]) continue;
    found.push([m[3], "*"]);
    for (const use of source.matchAll(new RegExp(`\\b${m[2].replace(/\$/g, "\\$")}\\.([A-Za-z_$][\\w$]*)`, "g"))) found.push([m[3], use[1]]);
  }
  // export * from "viem"; import "viem/x"; import("viem"); require("viem")
  for (const m of source.matchAll(new RegExp(`\\bexport\\s+\\*\\s*(?:as\\s+[A-Za-z_$][\\w$]*\\s+)?from\\s*${SPEC}`, "g"))) found.push([m[1], "*"]);
  for (const m of source.matchAll(new RegExp(`\\bimport\\s*${SPEC}`, "g"))) found.push([m[1], "*"]);
  for (const m of source.matchAll(new RegExp(`\\b(?:import|require)\\s*\\(\\s*${SPEC}\\s*\\)`, "g"))) found.push([m[1], "*"]);
  return found;
}

async function namesCheck(floor, declaring) {
  const modules = new Map();
  const load = async (spec) => {
    if (!modules.has(spec)) modules.set(spec, await outcome(() => import(spec)));
    return modules.get(spec);
  };
  const missing = [];
  for (const dir of packageDirs()) {
    const src = join(dir, "src");
    if (!existsSync(src)) continue;
    const seen = new Set();
    for (const file of sourceFiles(src)) {
      for (const [spec, name] of valueImports(readFileSync(file, "utf8"))) {
        const key = `${spec} ${name}`;
        const loaded = await load(spec);
        if (loaded.error) missing.push(`"${spec}" cannot be imported at ${floor} (${shown(file)})`);
        else if (name !== "*" && !(name in loaded.value)) missing.push(`${name} from "${spec}" (${shown(file)})`);
        seen.add(key);
      }
    }
    if (seen.size > 0 && !declaring.has(shown(dir))) fail(`${shown(dir)} imports viem in its src and declares no viem range in its package.json`);
    const bad = missing.filter((line) => line.includes(`(${shown(dir)}/`));
    if (bad.length === 0) ok(`${shown(dir)}/src: ${seen.size} value imports from viem, each exported by viem ${floor}`);
  }
  if (missing.length > 0) {
    fail(`viem ${floor} does not export what the source imports:\n  ${missing.join("\n  ")}\n  Either the code must not use these, or the peer range of every package (and the pin in tests/viem-floor/package.json) must be raised to the version that has them.`);
  }
}

// (d) the built packages, loaded beside the floor

const BUILT = {
  core: ["parseChallenge", "buildChallenge", "tokenRef", "sameToken", "normalizeTokenId", "proofHeaders", "readProofHeaders"],
  issuer: [
    "createIssuer",
    "toNodeHandler",
    "memoryStores",
    "authorize",
    "publicClientSignatureVerifier",
    "eoaSignatureVerifier",
    "signedByOwnKey",
    "VerifierUnavailable",
    "erc6551Controller",
    "sameController",
    "staticCallNoLookup",
    "FORWARD_STATICCALL",
    "STATICCALL_RAN_MARKER",
    "executionReverted",
    "findCause",
    "publicClientChainReader",
    "isRevert",
    "isNonexistentTokenRevert",
  ],
  client: ["createWalletPassClient", "checkChallengeScope"],
};

function newest(dir, pattern) {
  let latest = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) latest = Math.max(latest, newest(path, pattern));
    else if (pattern.test(name)) latest = Math.max(latest, stat.mtimeMs);
  }
  return latest;
}

async function loadBuilt(floor) {
  const loaded = {};
  // Copy first, import after: issuer and client import core.
  for (const name of Object.keys(BUILT)) {
    const from = join(repo, "packages", name);
    if (!existsSync(join(from, "dist", "index.js"))) fail(`packages/${name}/dist is missing: run pnpm build first`);
    if (newest(join(from, "src"), /\.(ts|tsx)$/) > newest(join(from, "dist"), /\.js$/)) {
      fail(`packages/${name}/dist is older than packages/${name}/src: run pnpm build first (this check loads what is built, and a stale build proves nothing)`);
    }
    const to = join(here, "node_modules", "@erc8426", name);
    rmSync(to, { recursive: true, force: true });
    mkdirSync(to, { recursive: true });
    cpSync(join(from, "dist"), join(to, "dist"), { recursive: true });
    cpSync(join(from, "package.json"), join(to, "package.json"));
  }
  for (const [name, wanted] of Object.entries(BUILT)) {
    const to = join(here, "node_modules", "@erc8426", name);
    // From inside the copy, "viem" must be the floor copy and nothing else.
    const seenFromCopy = realpathSync(createRequire(join(to, "dist", "index.js")).resolve("viem"));
    if (!seenFromCopy.startsWith(join(here, "node_modules", "viem"))) fail(`the copy of @erc8426/${name} would import viem from ${seenFromCopy}`);
    const imported = await outcome(() => import(`@erc8426/${name}`));
    if (imported.error) fail(`the built @erc8426/${name} does not load beside viem ${floor}: ${imported.error.name}: ${imported.error.message}`);
    const absent = wanted.filter((key) => !(key in imported.value));
    check(absent.length === 0, `the built @erc8426/${name} loads beside viem ${floor} (${Object.keys(imported.value).length} exports, the ${wanted.length} asked for among them)`, `missing ${absent.join(", ")}`);
    loaded[name] = imported.value;
  }
  return loaded;
}

// (e) behaviour beside the floor, on a real anvil

const freePort = () =>
  new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    cleanups.push(() => {
      server.closeAllConnections?.();
      server.close();
    });
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

async function startAnvil(path) {
  const port = await freePort();
  const child = spawn(path, ["-p", String(port)], { stdio: "ignore", windowsHide: true });
  cleanups.push(() => child.kill());
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) fail(`anvil exited at once (exit ${child.exitCode})`);
    const answer = await outcome(() => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }));
    if (answer.value?.ok) return url;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  fail("anvil did not answer within 30 s");
}

async function behaviour(floor, built) {
  const anvilPath = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil");
  if (!existsSync(anvilPath)) {
    if (process.env.VIEM_FLOOR_REQUIRE_ANVIL) fail(`anvil is not installed at ${anvilPath}, and VIEM_FLOOR_REQUIRE_ANVIL is set`);
    console.log(`SKIPPED: (e) behaviour beside viem ${floor}: anvil is not installed at ${anvilPath}. Install Foundry, or set VIEM_FLOOR_REQUIRE_ANVIL=1 to make this a failure.`);
    return false;
  }
  const viem = await import("viem");
  const { foundry } = await import("viem/chains");
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const { issuer, core } = built;

  const rpcUrl = await startAnvil(anvilPath);
  const rpc = async (method, params) => {
    const answer = await (await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (answer.error) fail(`${method} failed on anvil: ${JSON.stringify(answer.error)}`);
    return answer.result;
  };

  // A page on the server's own network: it counts what it is asked.
  let fetched = 0;
  const pageUrl = await listen((_request, response) => {
    fetched += 1;
    response.statusCode = 500;
    response.end("no");
  });

  // The same node behind a provider that can have an internal error, or
  // that answers as another node or a gateway does (see SHAPES below).
  let internalError = false;
  let wording = null;
  let wordingAtNumberedBlocksOnly = false;
  let wordingReplacesEveryAnswer = false;
  const providerUrl = await listen((request, response) => {
    let text = "";
    request.on("data", (chunk) => (text += chunk));
    request.on("end", async () => {
      response.setHeader("content-type", "application/json");
      const body = JSON.parse(text);
      if (internalError && body.method === "eth_call") {
        response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32603, message: "Internal error" } }));
        return;
      }
      const upstream = await fetch(rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body: text });
      const answered = await upstream.text();
      const namesNumber = typeof body.params?.[1] === "string" && /^0x[0-9a-fA-F]+$/.test(body.params[1]);
      const applies = wording && body.method === "eth_call" && (!wordingAtNumberedBlocksOnly || namesNumber);
      const error = applies ? JSON.parse(answered).error : undefined;
      // A failure replaces whatever the node said; a revert wording replaces a revert only.
      if (applies && (error || wordingReplacesEveryAnswer)) {
        const reworded = wording(error);
        response.statusCode = reworded.status ?? 200;
        if ("result" in reworded) {
          // Not an error at all: a result that the node never computed.
          response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: reworded.result }));
          return;
        }
        if (reworded.text !== undefined) {
          // Not JSON-RPC at all: a gateway's own page.
          response.setHeader("content-type", reworded.contentType);
          response.end(reworded.text);
          return;
        }
        response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: reworded.error }));
        return;
      }
      response.end(answered);
    });
  });

  const clientFor = (url) => viem.createPublicClient({ chain: foundry, transport: viem.http(url, { retryCount: 0, timeout: 10_000 }) });
  const client = clientFor(rpcUrl);
  const viaProvider = clientFor(providerUrl);
  /// A client with readContract only: what a hand written stand-in is.
  const readOnly = (from) => ({ readContract: (parameters) => from.readContract(parameters) });

  // Contracts as raw runtime bytecode, set with anvil_setCode.
  const word = (hex) => `63${hex}60e01b600052`; // PUSH4, shift to the top of the word, MSTORE at 0
  const revertWith = (payload) => {
    const length = viem.numberToHex((payload.length - 2) / 2, { size: 2 }).slice(2);
    return `0x61${length}61000f60003961${length}6000fd${payload.slice(2)}`;
  };
  const errorString = (text) => viem.encodeErrorResult({ abi: viem.parseAbi(["error Error(string message)"]), errorName: "Error", args: [text] });
  const at = (n) => viem.getAddress(`0x${"00".repeat(18)}f1${n.toString(16).padStart(2, "0")}`);
  const owner = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const A = { yes: at(1), no: at(2), reverts: at(3), emptyRevert: at(4), silent: at(5), lookup: at(6), token: at(7), bound: at(8), burned5: at(9), burned4: at(10), paused: at(11), noCode: at(12) };
  const code = {
    yes: `0x${word("1626ba7e")}60206000f3`,
    no: `0x${word("ffffffff")}60206000f3`,
    reverts: `0x${word("deadbeef")}60046000fd`,
    emptyRevert: "0x60006000fd",
    silent: "0x00",
    lookup: revertWith(
      viem.encodeErrorResult({
        abi: viem.parseAbi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]),
        errorName: "OffchainLookup",
        args: [A.lookup, [`${pageUrl}/internal/{sender}/{data}`], "0xc0ffee", "0x12345678", "0x"],
      }),
    ),
    // ownerOf, whatever the id: the owner.
    token: `0x73${owner.address.slice(2)}60005260206000f3`,
    // token(): (31337, the token contract, 42)
    bound: `0x617a6960005273${A.token.slice(2)}602052602a60405260606000f3`,
    burned5: revertWith(viem.encodeErrorResult({ abi: viem.parseAbi(["error ERC721NonexistentToken(uint256 tokenId)"]), errorName: "ERC721NonexistentToken", args: [42n] })),
    burned4: revertWith(errorString("ERC721: invalid token ID")),
    paused: revertWith(errorString("Pausable: paused")),
  };
  for (const [name, bytecode] of Object.entries(code)) await rpc("anvil_setCode", [A[name], bytecode]);
  // One block on top, so that the head, named by its number, has this code.
  await rpc("evm_mine", []);

  const YES = `0x1626ba7e${"0".repeat(56)}`;
  const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
  const threw = (result) => result.error !== undefined;

  // The forwarder
  const yes = await issuer.staticCallNoLookup(client, A.yes, "0x1626ba7e");
  check(yes.reverted === false && yes.data === YES, "forwarder: the target's return data comes back unchanged", JSON.stringify(yes));
  const none = await issuer.staticCallNoLookup(client, A.noCode, "0x1626ba7e");
  check(none.reverted === false && (none.data === undefined || none.data === "0x"), "forwarder: an address with no code is no data", JSON.stringify(none));
  const rawYes = (await client.call({ data: viem.concatHex([issuer.FORWARD_STATICCALL, A.yes, "0x1626ba7e"]) })).data;
  const rawNone = (await client.call({ data: viem.concatHex([issuer.FORWARD_STATICCALL, A.noCode, "0x1626ba7e"]) })).data;
  check(rawYes === viem.concatHex([issuer.STATICCALL_RAN_MARKER, YES]) && rawNone === issuer.STATICCALL_RAN_MARKER, "forwarder: what the node itself returns begins with the marker that proves the call ran (the marker alone for an address with no code)", `${rawYes} and ${rawNone}`);
  const reverted = await issuer.staticCallNoLookup(client, A.reverts, "0x1626ba7e");
  check(reverted.reverted === true && reverted.revertData === "0xdeadbeef", "forwarder: the target's revert data comes back unchanged", JSON.stringify(reverted));

  // ERC-3668: nothing an account names is ever fetched
  const message = "a challenge for the viem floor check";
  const anySignature = `0x${"11".repeat(65)}`;
  const verifier = issuer.publicClientSignatureVerifier(client);
  fetched = 0;
  const control = await outcome(() => client.call({ to: A.lookup, data: "0x1626ba7e" }));
  check(threw(control) && fetched === 1, "control: viem's own call WITH a `to` follows the OffchainLookup and fetches the URL once", `fetched ${fetched}`);
  fetched = 0;
  const lookup = await issuer.staticCallNoLookup(client, A.lookup, "0x1626ba7e");
  check(lookup.reverted === true && String(lookup.revertData).startsWith("0x556f1830") && fetched === 0, "forwarder: the same account is a revert, and nothing is fetched", `fetched ${fetched}, ${JSON.stringify(lookup).slice(0, 80)}`);
  const lookupVerdict = await verifier.verify({ address: A.lookup, message, signature: anySignature });
  check(lookupVerdict === false && fetched === 0, "verifier: that account is a plain no, and nothing is fetched", `fetched ${fetched}, verdict ${lookupVerdict}`);
  const lookupController = await issuer.erc6551Controller(client)(A.lookup, {});
  check(lookupController === null && fetched === 0, "erc6551Controller: that account has no controller, and nothing is fetched", `fetched ${fetched}, controller ${lookupController}`);

  // The verifier
  check((await verifier.verify({ address: owner.address, message, signature: await owner.signMessage({ message }) })) === true, "verifier: the account's own key is accepted");
  check((await verifier.verify({ address: owner.address, message, signature: await stranger.signMessage({ message }) })) === false, "verifier: a stranger's signature for that account is refused");
  check((await verifier.verify({ address: A.yes, message, signature: anySignature })) === true, "verifier: a deployed account that says yes is accepted");
  check((await verifier.verify({ address: A.no, message, signature: anySignature })) === false, "verifier: a deployed account that says no is refused");
  check((await verifier.verify({ address: A.reverts, message, signature: anySignature })) === false, "verifier: a deployed account that reverts is refused");
  const wrapped = viem.concatHex([
    viem.encodeAbiParameters([{ type: "address" }, { type: "bytes" }, { type: "bytes" }], [A.yes, "0x", await stranger.signMessage({ message })]),
    `0x${"6492".repeat(16)}`,
  ]);
  check((await verifier.verify({ address: A.noCode, message, signature: wrapped })) === false, "verifier: no code, an ERC-6492 wrapper around a stranger's bytes: refused");
  const deadNode = clientFor(`http://127.0.0.1:${await freePort()}`);
  const down = await outcome(() => issuer.publicClientSignatureVerifier(deadNode).verify({ address: A.yes, message, signature: anySignature }));
  check(down.error instanceof issuer.VerifierUnavailable, "verifier: a node that is down is VerifierUnavailable, never a verdict", down.error ? down.error.name : `answered ${down.value}`);

  // erc6551Controller, through `call` and through readContract alone
  const routes = [
    ["a client with `call`", client, viaProvider],
    ["a client with readContract only", readOnly(client), readOnly(viaProvider)],
  ];
  for (const [route, direct, throughProvider] of routes) {
    const read = issuer.erc6551Controller(direct, { chainId: foundry.id });
    const controller = await outcome(() => read(A.bound, {}));
    check(same(controller.value, owner.address), `erc6551Controller, ${route}: a token bound account gives the owner of its token`, controller.error ? `${controller.error.name}: ${controller.error.message}` : String(controller.value));
    for (const [what, address] of [
      ["an account with no code", A.noCode],
      ["a contract with no token() that answers nothing", A.silent],
      ["a revert with data no ABI here decodes", A.reverts],
      ["an empty revert", A.emptyRevert],
    ]) {
      const answer = await outcome(() => read(address, {}));
      check(answer.value === null && !threw(answer), `erc6551Controller, ${route}: ${what} gives null`, threw(answer) ? `threw ${answer.error.name}: ${String(answer.error.message).slice(0, 200)}` : String(answer.value));
    }
    internalError = true;
    const failed = await outcome(() => issuer.erc6551Controller(throughProvider, { chainId: foundry.id })(A.bound, {}));
    internalError = false;
    check(threw(failed), `erc6551Controller, ${route}: the provider's internal error (-32603) THROWS`, `answered ${failed.value}`);
  }

  // The issuer's own chain reader (readContract)
  const tokenAt = (contract) => core.tokenRef(foundry.id, contract, "42", "erc721");
  const reader = issuer.publicClientChainReader(client);
  check(same(await reader.ownerOf(tokenAt(A.token)), owner.address), "publicClientChainReader.ownerOf: a token that exists gives its owner");
  const burned5 = await outcome(() => reader.ownerOf(tokenAt(A.burned5)));
  check(burned5.value === null && !threw(burned5), "publicClientChainReader.ownerOf: a burned token (OpenZeppelin 5 ERC721NonexistentToken) gives null", threw(burned5) ? `threw ${burned5.error.name}` : String(burned5.value));
  const burned4 = await outcome(() => reader.ownerOf(tokenAt(A.burned4)));
  check(burned4.value === null && !threw(burned4), 'publicClientChainReader.ownerOf: a burned token (the old reason "ERC721: invalid token ID") gives null', threw(burned4) ? `threw ${burned4.error.name}` : String(burned4.value));
  check(threw(await outcome(() => reader.ownerOf(tokenAt(A.paused)))), "publicClientChainReader.ownerOf: a paused contract THROWS (a failed read, not a burn)");
  internalError = true;
  const readerFailed = await outcome(() => issuer.publicClientChainReader(viaProvider).ownerOf(tokenAt(A.token)));
  internalError = false;
  check(threw(readerFailed), "publicClientChainReader.ownerOf: the provider's internal error (-32603) THROWS", `answered ${readerFailed.value}`);

  // What other nodes and providers answer. anvil words a revert as code 3
  // "execution reverted"; these do not, and each REVERT wording below is
  // copied from a live public node's answer (2026-12-07). The FAILURES are
  // what a provider or a gateway in front of a node answers when the call
  // was not served: none of them may ever read as the chain's answer.
  //
  // The script's provider turns anvil's revert into each shape, and three
  // things are asked through it about a contract that reverts: the verifier
  // (is the signature the account's), and erc6551Controller through a client
  // with `call` and through one with readContract only.
  //
  // `gap: "readContract"` marks a shape that the readContract route does NOT
  // yet read as expected: that route is then printed, not counted, and the
  // run fails the day it starts to hold, so that the mark is removed.
  const SHAPES = [
    { expect: "answer", what: "geth, Sei, Sonic, Scroll (an empty revert)", say: () => ({ error: { code: -32000, message: "execution reverted" } }) },
    { expect: "answer", what: "Moonbeam, Astar (Frontier)", say: () => ({ error: { code: -32603, message: "VM Exception while processing transaction: revert", data: "0x" } }) },
    { expect: "answer", what: "Kaia (an empty revert)", say: () => ({ error: { code: -32000, message: "evm: execution reverted" } }) },
    { expect: "answer", what: "Hedera", say: () => ({ error: { code: 3, message: "[Request ID: 74000e07-bbb6-4731-ac09-6639e597e03b] execution reverted: CONTRACT_REVERT_EXECUTED", data: "0x" } }) },
    { expect: "answer", what: "Rootstock", say: () => ({ error: { code: -32015, message: "VM Exception while processing transaction: transaction reverted", data: "0x" } }) },
    { expect: "answer", what: "a node that puts the revert in an HTTP 500 answer", say: (error) => ({ status: 500, error }) },
    { expect: "failure", what: "a rate limit (-32005) whose message quotes the revert phrase", say: () => ({ error: { code: -32005, message: "too many requests (the last answer was: execution reverted)" } }) },
    { expect: "failure", what: "an HTTP 503 text page that quotes the revert phrase", say: () => ({ status: 503, contentType: "text/plain", text: "upstream connect error. last upstream answer: execution reverted" }) },
    { expect: "failure", what: "an HTTP 502 JSON body that is not a JSON-RPC error and quotes the phrase", say: () => ({ status: 502, contentType: "application/json", text: JSON.stringify({ error: { message: "bad gateway: upstream said execution reverted" } }) }) },
    // Beside viem 2.21.0 the readContract route cannot tell this one from a
    // revert with data no ABI decodes: that viem keeps only the first four
    // bytes of the data (`signature`) and drops the code.
    { expect: "failure", what: 'an internal error (-32603 "Internal error") that carries hex data', say: () => ({ error: { code: -32603, message: "Internal error", data: "0x12345678" } }), gap: "readContract" },
    { expect: "failure", what: 'a block the node has not reached (-32000 "header not found")', say: () => ({ error: { code: -32000, message: "header not found" } }) },
    { expect: "failure", what: "an HTTP 429 text answer", say: () => ({ status: 429, contentType: "text/plain", text: "Too Many Requests" }) },
    // Some nodes, asked for a block they have not reached, do not refuse:
    // they answer a result they never computed (live, 2026-12-07). The
    // forwarder proves that it ran with a marker in front of its result; a
    // client with readContract only has no such proof to ask for.
    { expect: "failure", numbered: true, what: "a result of null at a numbered block, for a call the node did not run (ApeChain, for a block it has not reached)", say: () => ({ result: null }), gap: "readContract" },
    { expect: "failure", numbered: true, what: 'a result of "0x" at a numbered block, for a call the node did not run (Flow EVM, Harmony)', say: () => ({ result: "0x" }), gap: "readContract" },
  ];
  for (const { expect, what, say, gap, numbered } of SHAPES) {
    // `numbered`: the provider answers this way only when a block NUMBER is
    // named, and the three questions name the head.
    const where = numbered ? { blockNumber: await client.getBlockNumber({ cacheTime: 0 }) } : {};
    wording = say;
    wordingAtNumberedBlocksOnly = Boolean(numbered);
    wordingReplacesEveryAnswer = expect === "failure";
    const verdict = await outcome(() => issuer.publicClientSignatureVerifier(viaProvider).verify({ address: A.emptyRevert, message, signature: anySignature, ...where }));
    const throughCall = await outcome(() => issuer.erc6551Controller(viaProvider, { chainId: foundry.id })(A.emptyRevert, where));
    const throughRead = await outcome(() => issuer.erc6551Controller(readOnly(viaProvider), { chainId: foundry.id })(A.emptyRevert, where));
    // With no block named the same provider must hand on what the node really said.
    const unnamed = numbered ? await outcome(() => issuer.publicClientSignatureVerifier(viaProvider).verify({ address: A.emptyRevert, message, signature: anySignature })) : null;
    wording = null;
    wordingAtNumberedBlocksOnly = false;
    wordingReplacesEveryAnswer = false;
    if (unnamed && unnamed.value !== false) fail(`the provider stand in of this script is wrong: with no block named it should hand on the node's own answer (a revert, so a plain no), and the verifier ${threw(unnamed) ? "threw " + unnamed.error.name : "said " + unnamed.value}`);
    const said = (result) => (threw(result) ? `threw ${result.error.name}` : String(result.value));
    const found = `verifier ${said(verdict)}, erc6551Controller ${said(throughCall)} through \`call\` and ${said(throughRead)} through readContract`;
    const isAnswer = expect === "answer";
    const mainHolds = isAnswer ? verdict.value === false && throughCall.value === null && !threw(throughCall) : verdict.error instanceof issuer.VerifierUnavailable && threw(throughCall);
    const readHolds = isAnswer ? throughRead.value === null && !threw(throughRead) : threw(throughRead);
    const routes = gap === "readContract" ? "through `call`" : "on both routes";
    const text = isAnswer
      ? `a revert as ${what} words it is the chain's answer: the verifier says no and erc6551Controller gives null ${routes}`
      : `${what} is no answer: the verifier is VerifierUnavailable and erc6551Controller THROWS ${routes}`;
    check(mainHolds && (gap === "readContract" || readHolds), text, found);
    if (gap === "readContract") {
      if (readHolds) fail(`${what}: the readContract route now reads this as expected. Remove \`gap\` from its entry in tests/viem-floor/run.mjs so that it is checked from now on`);
      console.log(`KNOWN GAP (not counted): ${what}: through readContract alone erc6551Controller ${isAnswer ? "does not give null" : "does not throw"}\n     found: ${found}`);
    }
  }
  return true;
}

async function main() {
  console.log("(b) the floor the packages declare, and the pin of this folder");
  const { floor, declaring } = declaredFloor();
  const pin = pinOfThisFolder();
  check(pin === floor, `tests/viem-floor/package.json pins viem to exactly the version the packages start at (${floor})`, `the pin is ${pin}. Change the pin and every package's range together`);

  console.log("(a) the pinned version, installed here");
  install(pin);

  console.log(`(c) every value import from viem exists in viem ${pin}`);
  await namesCheck(pin, declaring);

  console.log(`(d) the built packages load beside viem ${pin}`);
  const built = await loadBuilt(pin);

  console.log(`(e) behaviour beside viem ${pin}, on a real anvil`);
  const ran = await behaviour(pin, built);
  return { pin, ran };
}

const watchdog = setTimeout(() => {
  console.error("FAILED: the viem floor check did not finish within 5 minutes");
  for (const stop of cleanups.reverse()) stop();
  process.exit(1);
}, 300_000);

let exitCode = 0;
try {
  const { pin, ran } = await main();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`viem floor ${pin}: ${passed} checks passed${ran ? "" : ", behaviour on anvil SKIPPED"} (${seconds} s)`);
} catch (error) {
  exitCode = 1;
  console.error(error instanceof Failure ? `FAILED: ${error.message}` : `FAILED (unexpected): ${error?.stack ?? error}`);
  console.error(`viem floor check: stopped after ${passed} checks passed`);
} finally {
  clearTimeout(watchdog);
  for (const stop of cleanups.reverse()) {
    try {
      stop();
    } catch {
      // Stopping is best effort.
    }
  }
}
process.exit(exitCode);
