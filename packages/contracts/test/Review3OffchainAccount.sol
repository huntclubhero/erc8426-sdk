// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// Helper contract for the review round 3 test in tests/e2e
/// (review3-ccip-read.test.ts), which reads the bytecode from
/// packages/contracts/out. Not for deployment.

/// @notice What a stranger deploys and then names as "their account": asked
///  `isValidSignature`, it reverts with ERC-3668 `OffchainLookup`, naming a
///  URL of the deployer's choice. A caller that follows ERC-3668 (viem's
///  `call` does, by default, for a call that has a `to`) fetches that URL
///  and calls `answer` with what came back.
contract Review3OffchainAccount {
    error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

    string private _url;

    constructor(string memory url_) {
        _url = url_;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        string[] memory urls = new string[](1);
        urls[0] = _url;
        revert OffchainLookup(address(this), urls, hex"c0ffee", this.answer.selector, "");
    }

    /// @notice The callback: the first byte the URL answered with decides
    ///  whether this "account" says yes, so whoever deployed it reads that
    ///  byte off the verifier's verdict.
    function answer(bytes calldata response, bytes calldata) external pure returns (bytes4) {
        return response.length > 0 && response[0] == 0x01 ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }
}

import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/// @notice The same, for an account that reaches this code through an
///  EIP-7702 delegation: the URL is built from an immutable (the delegating
///  account's storage is its own, and empty), and `address(this)` is then
///  the delegating account, as ERC-3668 requires of `sender`.
contract Review3OffchainDelegate {
    error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData);

    uint256 private immutable _port;

    constructor(uint256 port_) {
        _port = port_;
    }

    function isValidSignature(bytes32, bytes calldata) external view returns (bytes4) {
        string[] memory urls = new string[](1);
        urls[0] = string.concat("http://127.0.0.1:", Strings.toString(_port), "/internal/admin/purge?confirm=yes&x={data}");
        revert OffchainLookup(address(this), urls, hex"c0ffee", this.answer.selector, "");
    }

    function answer(bytes calldata response, bytes calldata) external pure returns (bytes4) {
        return response.length > 0 && response[0] == 0x01 ? bytes4(0x1626ba7e) : bytes4(0xffffffff);
    }

    /// @notice ERC-6551 `token()`, answered the same way: for a reader that
    ///  asks an account which token it is bound to.
    function token() external view returns (uint256, address, uint256) {
        string[] memory urls = new string[](1);
        urls[0] = string.concat("http://127.0.0.1:", Strings.toString(_port), "/internal/token?x={data}");
        revert OffchainLookup(address(this), urls, hex"c0ffee", this.tokenAnswer.selector, "");
    }

    function tokenAnswer(bytes calldata, bytes calldata) external view returns (uint256, address, uint256) {
        return (block.chainid, address(0), 0);
    }
}
