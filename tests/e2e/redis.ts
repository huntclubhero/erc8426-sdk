import type { KeyValueStore } from "@erc8426/issuer";

/// A key-value store on a real Redis or Valkey, where REDIS_TEST_URL names one
///  (CI does), through the example app's own client. Undefined without one.
///  The example is typechecked by its own configuration, so it is loaded by
///  path and not by a typed import.
const url = process.env.REDIS_TEST_URL;
const from = (file: string): Promise<any> => import(/* @vite-ignore */ new URL(`../../examples/next-app/lib/${file}.ts`, import.meta.url).href);

export const testRedis: { kv: KeyValueStore; close(): Promise<void> } | undefined = url
  ? await (async () => {
      const client = (await from("storeRedis")).redisProtocolStore(url, { log: () => undefined });
      return { kv: (await from("kv")).storeKv(client) as KeyValueStore, close: () => client.close() as Promise<void> };
    })()
  : undefined;
