# @erc8426/contracts

Solidity for [ERC-8426](https://eips.ethereum.org/EIPS/eip-8426), the Wallet Pass Extension for NFTs (merged as a Draft): the interface, an OpenZeppelin base contract, the optional issuer identity commitment, an ERC-4907 rental extension, an on-chain bound for pass-reachable actions, and seven worked use cases with full Foundry tests.

ERC-8426 lets an ERC-721 token advertise a native mobile wallet pass (Apple Wallet, Google Wallet). On chain it adds only discovery (`passURI`) and a freshness signal (`PassUpdate`, `BatchPassUpdate`); pass generation, signing, delivery and the authorization of pass actions live off chain (see the other packages in this SDK).

| Path | What it is |
| - | - |
| `src/IERC721WalletPass.sol` | The interface, exactly as in the spec. ERC-165 id `0xef5f1e71`. |
| `src/ERC721WalletPass.sol` | Abstract OZ `ERC721` extension: `passURI`, settable base, `_passUpdate`, `_batchPassUpdate`, pass update on transfer, optional ERC-4906 mirror. |
| `src/extensions/ERC721WalletPassRentable.sol` | ERC-4907 rentals with a documented entitlement precedence (`passHolderOf`). |
| `src/IERC721WalletPassIssuer.sol` | The OPTIONAL issuer identity commitment interface, exactly as in the spec. ERC-165 id `0x470be7e9`. |
| `src/extensions/ERC721WalletPassIssuer.sol` | The base plus the commitment: `passIssuer()` returns the JSON object the manifest's `issuer` member carries, with an internal setter. |
| `src/utils/BoundedAction.sol` | The on-chain half of the spec's capability configuration: operator actions limited by action id, rate and value, inspectable, revocable per token by its owner. |
| `src/examples/*.sol` | `PetPass`, `StoredValueCard`, `StakingPass`, `EventTicketPass`, `MembershipPass`, `IdentityCredential`, `RentalPass`. |
| `src/mocks/*.sol` | `MockERC20` (6 decimal stablecoin stand-in), `MockERC721` (open minting), and `MockSmartAccount` (one-signer ERC-1271 contract account that holds ERC-721s), for tests and local demos only. |
| `src/interfaces/` | `IERC4907`, `IERC5192`. |
| `abi/*.json` | ABI arrays for TypeScript (`import petPassAbi from "@erc8426/contracts/abi/PetPass.json"`). |
| `artifacts/*.json` | `{ contractName, abi, bytecode }` for each deployable contract (examples and mocks). |

## Install

### npm (Hardhat, Foundry with node_modules, or ABIs for TypeScript)

```sh
pnpm add @erc8426/contracts
```

OpenZeppelin Contracts 5.1 comes in as a dependency. Hardhat resolves `@erc8426/contracts/src/...` and `@openzeppelin/contracts/...` from `node_modules` on its own. In a Foundry project, add remappings:

```text
@erc8426/contracts/=node_modules/@erc8426/contracts/
@openzeppelin/contracts/=node_modules/@openzeppelin/contracts/
```

### Foundry only

Copy or vendor `src/` into your `lib/` (for example as `lib/erc8426/src`) and remap `@erc8426/contracts/=lib/erc8426/` alongside your existing OpenZeppelin 5.x remapping. The sources import OpenZeppelin as `@openzeppelin/contracts/...`.

Solidity `^0.8.24`; this package builds and tests with solc 0.8.26 (see `foundry.toml`).

## Usage

### A wallet pass collection

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ERC721WalletPass} from "@erc8426/contracts/src/ERC721WalletPass.sol";

contract LoyaltyCard is ERC721WalletPass, Ownable {
    mapping(uint256 => uint256) public points;

    constructor(address owner_)
        ERC721("Loyalty Card", "LOYAL")
        // Base encodes chain and contract so one server can serve many collections.
        ERC721WalletPass("https://passes.example/wallet-pass/eip155/8453/0xYourContract/")
        Ownable(owner_)
    {}

    function addPoints(uint256 tokenId, uint256 amount) external onlyOwner {
        points[tokenId] += amount;
        _passUpdate(tokenId); // the pass renders points, so signal staleness
    }

    function setPassBaseURI(string calldata base) external onlyOwner {
        _setPassBaseURI(base);
    }
}
```

What you get:

- `passURI(tokenId)` returns base + decimal id. It reverts with `ERC721NonexistentToken` for unminted or burned ids, as the spec requires, and with `ERC721WalletPassNoPassBaseURI` while no base is set (an empty string is not a URI that resolves to a manifest).
- `supportsInterface(0xef5f1e71)` returns true.
- `PassUpdate` fires on every mint, transfer and burn. The spec asks issuers to update or visibly supersede a previous owner's pass and to rotate acquisition URLs once a transfer is observed; emitting from the transfer hook gives every pass distributor that signal without extra call sites. Override `_passUpdateOnTransfer()` to return false if your pass does not depend on the holder.
- `_batchPassUpdate(from, to)` for collection-wide refreshes; the range is inclusive and reverts if inverted.
- Override `_mirrorsMetadataUpdates()` to return true if you serve the manifest in `tokenURI` metadata (public configuration only). Pass updates then also emit ERC-4906 `MetadataUpdate` / `BatchMetadataUpdate` and `supportsInterface(0x49064906)` returns true.

### Rentals (ERC-4907)

Inherit `ERC721WalletPassRentable` instead. `setUser` emits `UpdateUser` and `PassUpdate`, a transfer clears the rental, and `passHolderOf(tokenId)` returns the one account entitled to pass actions right now: the active renter if there is one, otherwise the owner. That is the precedence rule the spec asks for ("a rental entitlement SHOULD be exclusive of the owner"). Verifiers must read it fresh on every request. Rental expiry is passive (no event); render it as a relative date on the pass.

### Committing to the platform signer (optional)

ERC-8426 lets a contract say on chain who signs its passes, so a client can check a pass against something the contract asserts and not only the endpoint. Inherit `ERC721WalletPassIssuer` and give it the JSON object your manifests carry as `issuer`:

```solidity
import {ERC721WalletPassIssuer} from "@erc8426/contracts/src/extensions/ERC721WalletPassIssuer.sol";

contract Card is ERC721WalletPassIssuer, Ownable {
    constructor(string memory passBaseURI_, string memory passIssuer_)
        ERC721("Card", "CARD") ERC721WalletPass(passBaseURI_) ERC721WalletPassIssuer(passIssuer_) Ownable(msg.sender) {}

    function setPassIssuer(string calldata json) external onlyOwner { _setPassIssuer(json); }
}
// passIssuer_: {"apple":{"teamIdentifier":"A1B2C3D4E5","passTypeIdentifier":"pass.example.card"},"google":{"issuerId":"3388000000012345678"}}
```

`supportsInterface(0x470be7e9)` is then true, and the standard obliges your Pass Issuer to send `issuer` in every manifest for the contract, equal member for member to what `passIssuer()` returns (`manifestIssuer` in `@erc8426/issuer`). The contract stores the string as given and does not parse it, so check it before you set it (`parsePassIssuerJson` in `@erc8426/core`). An issuer migration is a transaction: change the contract and the manifest together, since a client that sees them differ is asked not to install the pass. The constructor and `_setPassIssuer` refuse an empty string, so a contract that reports the interface always has an identity to return; do not inherit the extension before you know yours.

### Bounding a pass-reachable action

The spec's capability configuration lets a pass link trigger an action without a per-action signature only if, among other conditions, the action cannot transfer, burn or approve the token, its effect under unlimited repetition is bounded and documented, and the owner can rotate the link. `BoundedAction` puts the bound on chain:

```solidity
import {BoundedAction} from "@erc8426/contracts/src/utils/BoundedAction.sol";

contract CoffeeCard is ERC721WalletPass, BoundedAction, Ownable {
    bytes32 public constant STAMP = keccak256("STAMP");

    constructor(address owner_) ERC721("Coffee", "CUP") ERC721WalletPass("https://p.example/") Ownable(owner_) {
        // At most 3 stamps per card per day, moving no value.
        _configureAction(STAMP, 3, 1 days, 0, 0);
    }

    function setOperator(address relayer, bool allowed) external onlyOwner {
        _setActionOperator(relayer, allowed);
    }

    function stamp(uint256 tokenId) external onlyBoundedAction(STAMP, tokenId, 0) {
        // ... update state ...
        _passUpdate(tokenId);
    }

    function _boundedActionOwner(uint256 tokenId) internal view override returns (address) {
        return _requireOwned(tokenId);
    }
}
```

- Only appointed operators (your relayer or a scoped session key) pass the guard, and only for the action id the function names. `_setActionOperator` appoints a key for every bounded action; `_setActionOperatorFor(operator, actionId, allowed)` limits a key to one action id, which is what the spec means by authority "limited on chain to the function the link invokes".
- `actionBound(actionId)` returns `(maxPerWindow, windowSeconds, maxValuePerCall, maxValuePerWindow, frozen)`: this is the bound you document. `actionUsage` and `remainingInWindow` show live usage.
- The token owner calls `setAllOperatorsRevoked(tokenId, true)` to switch every operator off for their token at once, including keys the issuer appoints or rotates in later. Only the owner can switch it back on. `setOperatorRevoked(tokenId, operator, true)` revokes one key only, so it does not cover a rotated key: point holders at `setAllOperatorsRevoked` as the remedy.
- Revocations are keyed to (token, owner). They last for that owner's tenure and do not bind a buyer, and they apply again if the same owner later holds the token again.
- Callers are read with `_msgSender()`, so the guard works behind an ERC-2771 forwarder when your contract overrides it.
- `_freezeActionBound(actionId)` makes the bound tighten-only, turning it into a commitment.
- Windows are fixed, not sliding: over time the rate is at most `maxPerWindow` per `windowSeconds`, but two back-to-back windows allow up to twice the cap inside one span of `windowSeconds`. State the bound with that factor.
- It does not replace the fresh entitlement read (spec check 2). Your verifier still reads `ownerOf` at request time before submitting the operator transaction.

## Examples and their security model

Each example's header comment explains, per the spec's capability conditions, what a pass link may reach and what needs the owner's own signed transaction.

| Example | Use case | Pass-reachable (capability link or scan) | Owner or role signature only | Why |
| - | - | - | - | - |
| `PetPass` | WALLETCHI-style care game; a need unmet for `lapseSeconds` kills the pet | `feed`, `water`, `play` through the operator | transfer, approve, `setAllOperatorsRevoked` / `setOperatorRevoked` | Care cannot move the token or value; `BoundedAction` caps it (default 4 of each per day). The owner may also care directly, unbounded, on the signed path. |
| `StoredValueCard` | Stablecoin spending card with punches (PUNCHCARD) | `charge` (per-tx and daily caps, registered merchants only), `redeemReward` | `withdraw` (any amount, any recipient), transfer, approve | A charge moves value, so it is value-bounded on chain; the documented worst case of a leaked QR is the daily cap spent at registered merchants. The daily cap bounds the rate; total exposure is the card balance. The CHARGE bound is frozen at deployment (caps can be lowered, never raised). Withdraw is an unbounded transfer to a chosen address, which no link may reach. **An ERC-721 approval exposes the balance:** an approved account can transfer the card to itself and then withdraw. Every token-moving function is `nonReentrant`. The header maps the design onto an ERC-6551 account with an issuer spender. |
| `StakingPass` | Stake an NFT, carry the position on a pass, accrue ERC-20 rewards | `claim` through the operator (CLAIM bound, 24 per receipt per day) | `unstake` (burns the receipt, returns the NFT), transfer; the owner or an approved account may also claim directly | `claim` pays only the current receipt owner and never more than accrued. It is not permissionless: a stranger could otherwise push rewards into an escrow or vault holding the receipt, stranding them. Unstake burns, which the spec forbids through a link. Token paths are `nonReentrant`. |
| `EventTicketPass` | Tickets that become keepsakes after the show; ERC-2981 royalties | none (door staff sign `checkIn`) | `checkIn` (DOOR_ROLE, once per ticket, from `doorsOpenAt` until the end), issuer minting, `endShow` (ISSUER_ROLE, once per show, after the end time; it only signals) | The scanned pass only selects the ticket; the door account's signature authorizes it. Check-in opens `doorsOpenBefore` (default 2 hours) ahead of the start, so a leaked barcode cannot be spent days early. Show end emits one `BatchPassUpdate` over the show's reserved id range, and only the issuer can cause it: the signal costs a render for every ticket it names, and no ticket holder has standing in all of them. |
| `MembershipPass` | Tiered, expiring membership | none (a renew page is signed by the payer) | `renew` (payer), `issuerRenew`, `setTier` (issuer) | Renewal is paid by whoever calls it and only extends; nothing moves the token. |
| `IdentityCredential` | Soulbound credential (ERC-5192), revocable, expiring | none | `issue` (attester); `revoke`, `extend` (the issuing attester, or DEFAULT_ADMIN_ROLE); `renounce`, `requestPassRotation` (holder) | A soulbound token never transfers, so transfer-driven link rotation never fires: rotation on the owner's request is the only remedy, and `requestPassRotation` signals it on chain. `renounce` burns the token but keeps the credential record, so a revocation survives for audit. |
| `RentalPass` | Rentable access pass (ERC-4907); the renter holds the pass during a rental | whatever the issuer exposes, entitled by `passHolderOf` (renter exclusive of owner while a rental is active) | `setUser` (owner or approved), transfer, approve | `setUser` changes who is entitled, so it is never pass-reachable; the renter cannot extend their own rental; a transfer clears the rental. Expiry is passive. |

Passive changes (death by lapse, reward accrual, membership or rental expiry, a show ending) happen without a transaction and so without an event. Render them as relative dates or rates on the pass.

The examples are teaching code. They had one external review, whose findings are fixed and pinned by `test/AuditRegressions.t.sol`, but they are not a production audit. Review them before deploying anything that holds value.

## Build, test, ABIs

```sh
cd packages/contracts
forge build
forge test
node scripts/export-abis.mjs   # or: pnpm run build (does both)
```

Foundry writes full artifacts (ABI, bytecode, metadata) to `out/<File>.sol/<Contract>.json`. `scripts/export-abis.mjs` copies the ABI arrays of the public contracts to `abi/<Contract>.json`, and for every deployable contract (examples and mocks) writes `{ contractName, abi, bytecode }` to `artifacts/<Contract>.json`. Both ship in the npm package, so TypeScript can deploy without Foundry:

```ts
import petPass from "@erc8426/contracts/artifacts/PetPass.json";
const hash = await wallet.deployContract({
  abi: petPass.abi,
  bytecode: petPass.bytecode as `0x${string}`,
  args: [passBaseURI, issuer, 3n * 86400n],
});
```

### Setup: forge-std

Tests and the deploy script use forge-std from `lib/forge-std`, which is gitignored. `pnpm test:contracts` from the repository root puts it there when it is missing (`scripts/ensure-forge-std.mjs`). To run `forge` directly on a fresh clone, from the repository root, run:

```sh
git clone --depth 1 --branch v1.16.2 https://github.com/foundry-rs/forge-std packages/contracts/lib/forge-std
```

### Local deployment

```sh
anvil
pnpm run deploy:local
```

`script/DeployExamples.s.sol` deploys the mocks and every example, appoints the operator, registers it as a merchant and door account, funds the staking reward pool, sets base URIs of the form `<origin>/wallet-pass/eip155/<chainId>/<contract>/`, and logs the addresses. Optional env: `OPERATOR` (defaults to anvil's second dev account) and `PASS_BASE_URL` (defaults to `http://localhost:3000`). It signs through anvil's unlocked account, so no key is involved. The mocks mint to anyone: never deploy them to a public network.

## License

MIT. The ERC-8426 specification text itself is CC0.
