// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";
import {IERC721Receiver} from "@openzeppelin/contracts/token/ERC721/IERC721Receiver.sol";
import {IERC1155Receiver} from "@openzeppelin/contracts/token/ERC1155/IERC1155Receiver.sol";
import {IERC165} from "@openzeppelin/contracts/utils/introspection/IERC165.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

/// @title MockTokenBoundAccount
/// @notice A minimal account in the shape of ERC-6551, for tests and demos:
///  it is controlled by whoever owns one token of a parent ERC-721
///  collection. Selling that parent token hands the account, and everything
///  it holds, to the buyer, with no transfer of what the account holds.
/// @dev What it shares with ERC-6551: `token()` returns the chain id, the
///  parent collection and the parent token id, and the account's controller
///  is `ownerOf` of that token. What it does not: it is deployed directly
///  with constructor arguments, not as a registry proxy with appended
///  immutable data, and it has no `state()` or executable interface id.
///  `isValidSignature(hash, signature)` recovers `hash` directly against the
///  current controller, so a signature the previous controller made stops
///  validating the moment the parent token moves. No replay protection is
///  added: this is a test mock, not a wallet. NEVER hold real value in it.
contract MockTokenBoundAccount is IERC1271, IERC721Receiver, IERC1155Receiver {
    uint256 private immutable _parentChainId;
    address private immutable _parentContract;
    uint256 private immutable _parentTokenId;

    error MockTokenBoundAccountNotController(address caller);
    error MockTokenBoundAccountCallFailed(bytes returnData);

    constructor(address parentContract_, uint256 parentTokenId_) {
        _parentChainId = block.chainid;
        _parentContract = parentContract_;
        _parentTokenId = parentTokenId_;
    }

    /// @notice The token this account is bound to, as ERC-6551 returns it.
    function token() public view returns (uint256 chainId, address tokenContract, uint256 tokenId) {
        return (_parentChainId, _parentContract, _parentTokenId);
    }

    /// @notice The account's controller right now: the owner of the parent
    ///  token. Named `owner` as in the ERC-6551 reference account.
    function owner() public view returns (address) {
        return IERC721(_parentContract).ownerOf(_parentTokenId);
    }

    /// @inheritdoc IERC1271
    function isValidSignature(bytes32 hash, bytes memory signature) external view returns (bytes4) {
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        return err == ECDSA.RecoverError.NoError && recovered == owner()
            ? IERC1271.isValidSignature.selector
            : bytes4(0xffffffff);
    }

    /// @notice Make a call from the account. Controller only.
    function execute(address to, uint256 value, bytes calldata data) external payable returns (bytes memory result) {
        if (msg.sender != owner()) revert MockTokenBoundAccountNotController(msg.sender);
        bool ok;
        (ok, result) = to.call{value: value}(data);
        if (!ok) revert MockTokenBoundAccountCallFailed(result);
    }

    /// @inheritdoc IERC721Receiver
    function onERC721Received(address, address, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC721Receiver.onERC721Received.selector;
    }

    /// @inheritdoc IERC1155Receiver
    function onERC1155Received(address, address, uint256, uint256, bytes calldata) external pure returns (bytes4) {
        return IERC1155Receiver.onERC1155Received.selector;
    }

    /// @inheritdoc IERC1155Receiver
    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata)
        external
        pure
        returns (bytes4)
    {
        return IERC1155Receiver.onERC1155BatchReceived.selector;
    }

    /// @inheritdoc IERC165
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == type(IERC165).interfaceId || interfaceId == type(IERC721Receiver).interfaceId
            || interfaceId == type(IERC1155Receiver).interfaceId || interfaceId == type(IERC1271).interfaceId;
    }

    receive() external payable {}
}
