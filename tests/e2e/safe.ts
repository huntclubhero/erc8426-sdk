import { createRequire } from "node:module";
import type { Address, Hex } from "viem";

/// Safe 1.4.1 for the tests: the runtime code that Safe publishes
///  (`@safe-global/safe-contracts`, LGPL-3.0, a development dependency), which
///  is byte for byte what is deployed on mainnet, with the addresses there.
const built = (path: string) => (createRequire(import.meta.url)(`@safe-global/safe-contracts/build/artifacts/contracts/${path}.json`) as { deployedBytecode: Hex }).deployedBytecode;

export const SAFE_CODE: Record<"safe141" | "handler141" | "factory141", { address: Address; code: Hex }> = {
  safe141: { address: "0x41675C099F32341bf84BFc5382aF534df5C7461a", code: built("Safe.sol/Safe") },
  handler141: { address: "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99", code: built("handler/CompatibilityFallbackHandler.sol/CompatibilityFallbackHandler") },
  factory141: { address: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", code: built("proxies/SafeProxyFactory.sol/SafeProxyFactory") },
};
