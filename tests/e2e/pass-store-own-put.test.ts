// SPDX-License-Identifier: MIT
import { describe, expect, it, vi } from "vitest";
import { memoryKv } from "@erc8426/issuer";
import { issuerOver, lib, person, simulated, CONTRACT } from "./pass-store-world.js";

const makes = { memoryStores: () => lib.memoryStores(), kvStores: () => lib.kvStores(memoryKv(), { chainId: 31337, contract: CONTRACT }) };
describe.each(Object.keys(makes) as (keyof typeof makes)[])("%s", (name) => {
  it("put is wrapped AFTER createIssuer (a spy, tracing): a first claim works and goes through it", async () => {
    const alice = person();
    const stores = makes[name]();
    const w = issuerOver(stores, simulated({ holder: alice.address, owners: [] }).node(false).options);
    const spy = vi.spyOn(w.issuer.stores.passes, "put");
    const end = await w.claim(alice.address, alice).then((r) => r.status, (e) => String(e));
    expect(end).toBe(200);
    console.error(name, "calls of the spy:", spy.mock.calls.length);
  });
  it("put is wrapped BEFORE createIssuer", async () => {
    const alice = person();
    const stores = makes[name]();
    const spy = vi.spyOn(stores.passes, "put");
    const w = issuerOver(stores, simulated({ holder: alice.address, owners: [] }).node(false).options);
    expect((await w.claim(alice.address, alice)).status).toBe(200);
    expect(spy.mock.calls.length).toBeGreaterThan(0);
  });
  it("shapes: frozen, inherits, class field, proxies", async () => {
    const mine = async () => {};
    const s = makes[name]().passes;
    const frozen = Object.freeze(makes[name]().passes);
    const child = Object.create(s, { put: { value: mine } });
    const childFrozen = Object.create(frozen);
    childFrozen.replace = mine;
    const t = makes[name]().passes;
    const proxyReceiver = new Proxy(t, { get: (o, p, r) => (p === "put" ? mine : Reflect.get(o, p, r)) });
    const proxyPlain = new Proxy(t, { get: (o, p) => (p === "put" ? mine : (o as any)[p]) });
    const proxyTrace = new Proxy(t, { get: (o, p, r) => { const v = Reflect.get(o, p, r); return typeof v === "function" ? v.bind(o) : v; } });
    const has = (x: any) => [typeof x.create, typeof x.replace].join();
    console.error(name, { own: has(s), frozen: has(frozen), child: has(child), childOfFrozenAssigned: has(childFrozen), proxyReceiver: has(proxyReceiver), proxyPlain: has(proxyPlain), proxyTrace: has(proxyTrace) });
  });
});
