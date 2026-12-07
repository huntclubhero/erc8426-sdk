import { describe, expect, it } from "vitest";
import * as viem from "viem";

import { ERC6492_VALIDATOR_BYTECODE, erc6492ValidatorAbi } from "../src/erc6492Validator.js";

/// The ERC-6492 validator is kept in this package (viem exports it only from
///  2.37.0; the package supports viem from 2.21.0). This checks the copy
///  against the installed viem where viem has it, so a change there is seen.
describe("the package's copy of the ERC-6492 validator", () => {
  it("is byte for byte what the installed viem ships", () => {
    const shipped = viem as unknown as { erc6492SignatureValidatorByteCode?: string; erc6492SignatureValidatorAbi?: unknown };
    expect(shipped.erc6492SignatureValidatorByteCode).toBeDefined();
    expect(ERC6492_VALIDATOR_BYTECODE).toBe(shipped.erc6492SignatureValidatorByteCode);
    expect(erc6492ValidatorAbi).toEqual(shipped.erc6492SignatureValidatorAbi);
  });

  it("no source file of the issuer imports a name viem added after 2.21.0 for it", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(__dirname, "..", "src");
    for (const file of readdirSync(dir)) {
      const text = readFileSync(join(dir, file), "utf8");
      expect(text.includes("erc6492SignatureValidatorByteCode") && /import[^;]*erc6492SignatureValidatorByteCode[^;]*from "viem"/.test(text), file).toBe(false);
      expect(/import[^;]*erc6492SignatureValidatorAbi[^;]*from "viem"/.test(text), file).toBe(false);
    }
  });
});
