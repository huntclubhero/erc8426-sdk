// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC721} from "@openzeppelin/contracts/token/ERC721/IERC721.sol";

import {PetPass} from "../src/examples/PetPass.sol";
import {StakingPass} from "../src/examples/StakingPass.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockERC721} from "../src/mocks/MockERC721.sol";

/// The on-chain bound of a pass-reachable action must hold for the relayer
///  whatever else the relayer is. A holder who approves the relayer (one
///  `setApprovalForAll`, asked for by a careless front end, or `approve` for
///  one token) must not thereby lift the bound from the bearer links that
///  act through it.
contract RelayerApprovedTest is Test {
    PetPass internal pets;
    StakingPass internal staking;
    MockERC721 internal nfts;
    MockERC20 internal reward;

    address internal issuer = makeAddr("issuer");
    address internal relayer = makeAddr("relayer");
    address internal holder = makeAddr("holder");
    address internal friend = makeAddr("friend");
    uint256 internal petId;
    uint256 internal receiptId;

    function setUp() public {
        vm.warp(1_700_000_000);
        pets = new PetPass("https://pets.example/", issuer, 3 days);
        nfts = new MockERC721("Friends", "FRND");
        reward = new MockERC20("Reward", "RWD", 18);
        staking = new StakingPass("https://stake.example/", issuer, IERC721(address(nfts)), IERC20(address(reward)), 1e18);
        reward.mint(address(staking), 1_000_000e18);
        vm.startPrank(issuer);
        pets.setActionOperator(relayer, true);
        staking.setActionOperator(relayer, true);
        petId = pets.mint(holder);
        vm.stopPrank();
        uint256 nftId = nfts.mint(holder);
        vm.startPrank(holder);
        nfts.approve(address(staking), nftId);
        receiptId = staking.stake(nftId);
        vm.stopPrank();
    }

    /// Feed ten times as `caller`, a minute apart; count the ones that land.
    function _feeds(address caller) internal returns (uint256 landed) {
        for (uint256 i = 0; i < 10; i++) {
            vm.warp(block.timestamp + 60);
            vm.prank(caller);
            try pets.feed(petId) {
                landed++;
            } catch {}
        }
    }

    /// Claim thirty times as `caller`, a minute apart (the CLAIM bound is
    ///  24 per receipt per day); count the ones that land.
    function _claims(address caller) internal returns (uint256 landed) {
        for (uint256 i = 0; i < 30; i++) {
            vm.warp(block.timestamp + 60);
            vm.prank(caller);
            try staking.claim(receiptId) {
                landed++;
            } catch {}
        }
    }

    // PetPass

    function test_Pet_PlainRelayerIsBounded() public {
        assertEq(_feeds(relayer), 4);
    }

    function test_Pet_RelayerApprovedForAllIsStillBounded() public {
        vm.prank(holder);
        pets.setApprovalForAll(relayer, true);
        assertEq(_feeds(relayer), 4);
    }

    function test_Pet_RelayerApprovedForTheTokenIsStillBounded() public {
        vm.prank(holder);
        pets.approve(relayer, petId);
        assertEq(_feeds(relayer), 4);
    }

    function test_Pet_RelayerThatOwnsTheTokenIsStillBounded() public {
        vm.prank(holder);
        pets.transferFrom(holder, relayer, petId);
        assertEq(_feeds(relayer), 4);
    }

    function test_Pet_OwnerAndApprovedNonOperatorKeepTheUnboundedSignedPath() public {
        assertEq(_feeds(holder), 10);
        vm.prank(holder);
        pets.approve(friend, petId);
        assertEq(_feeds(friend), 10);
    }

    function test_Pet_HolderRevocationStopsAnApprovedRelayer() public {
        vm.startPrank(holder);
        pets.setApprovalForAll(relayer, true);
        pets.setOperatorRevoked(petId, relayer, true);
        vm.stopPrank();
        assertEq(_feeds(relayer), 0);
    }

    // StakingPass

    function test_Staking_PlainRelayerIsBounded() public {
        assertEq(_claims(relayer), 24);
    }

    function test_Staking_RelayerApprovedForAllIsStillBounded() public {
        vm.prank(holder);
        staking.setApprovalForAll(relayer, true);
        assertEq(_claims(relayer), 24);
    }

    function test_Staking_RelayerApprovedForTheReceiptIsStillBounded() public {
        vm.prank(holder);
        staking.approve(relayer, receiptId);
        assertEq(_claims(relayer), 24);
    }

    function test_Staking_OwnerKeepsTheUnboundedSignedPath() public {
        assertEq(_claims(holder), 30);
    }

    function test_Staking_ScopedRelayerApprovedForAllIsStillBounded() public {
        address scoped = makeAddr("scoped");
        bytes32 claimId = staking.CLAIM();
        vm.prank(issuer);
        staking.setActionOperatorFor(scoped, claimId, true);
        vm.prank(holder);
        staking.setApprovalForAll(scoped, true);
        assertEq(_claims(scoped), 24);
    }
}
