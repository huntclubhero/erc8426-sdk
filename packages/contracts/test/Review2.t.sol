// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

import {PetPass} from "../src/examples/PetPass.sol";
import {BoundedAction} from "../src/utils/BoundedAction.sol";

/// Review round 2 (2026-12-07). PetPass: an account that is an action
///  operator for ANY care never takes the unbounded owner or approved path,
///  for any care. A relayer appointed for feeding alone
///  (`setActionOperatorFor`) and then approved by the holder used to water
///  and play with no bound and past the holder's revocation, because
///  operator status was asked for the care being called only.
contract Review2ScopedRelayerTest is Test {
    PetPass internal pets;
    address internal issuer = makeAddr("issuer");
    address internal feedRelayer = makeAddr("feedRelayer");
    address internal holder = makeAddr("holder");
    address internal friend = makeAddr("friend");
    uint256 internal petId;

    function setUp() public {
        vm.warp(1_700_000_000);
        pets = new PetPass("https://pets.example/", issuer, 3 days);
        vm.startPrank(issuer);
        pets.setActionOperatorFor(feedRelayer, pets.FEED(), true);
        petId = pets.mint(holder);
        vm.stopPrank();
    }

    function _waters(address caller) internal returns (uint256 landed) {
        for (uint256 i = 0; i < 10; i++) {
            vm.warp(vm.getBlockTimestamp() + 60);
            vm.prank(caller);
            try pets.water(petId) {
                landed++;
            } catch {}
        }
    }

    function _plays(address caller) internal returns (uint256 landed) {
        for (uint256 i = 0; i < 10; i++) {
            vm.warp(vm.getBlockTimestamp() + 60);
            vm.prank(caller);
            try pets.play(petId) {
                landed++;
            } catch {}
        }
    }

    function _feeds(address caller) internal returns (uint256 landed) {
        for (uint256 i = 0; i < 10; i++) {
            vm.warp(vm.getBlockTimestamp() + 60);
            vm.prank(caller);
            try pets.feed(petId) {
                landed++;
            } catch {}
        }
    }

    /// The scope holds while the relayer is only an operator: it cannot water.
    function test_ScopedRelayerCannotWaterAtAll() public {
        assertEq(_waters(feedRelayer), 0);
        assertEq(_feeds(feedRelayer), 4);
    }

    /// Approved for all: still 4 feeds, and still no water and no play.
    function test_ScopedRelayerApprovedForAllStaysInItsScopeAndBound() public {
        vm.prank(holder);
        pets.setApprovalForAll(feedRelayer, true);
        assertEq(_feeds(feedRelayer), 4);
        assertEq(_waters(feedRelayer), 0);
        assertEq(_plays(feedRelayer), 0);
    }

    /// Approved for the one token: the same.
    function test_ScopedRelayerApprovedForTheTokenStaysInItsScopeAndBound() public {
        vm.prank(holder);
        pets.approve(feedRelayer, petId);
        assertEq(_feeds(feedRelayer), 4);
        assertEq(_waters(feedRelayer), 0);
        assertEq(_plays(feedRelayer), 0);
    }

    /// A care outside its scope is refused as an unauthorized operator, by name.
    function test_ScopedRelayerApprovedIsRefusedOutsideItsScopeAsAnOperator() public {
        vm.prank(holder);
        pets.setApprovalForAll(feedRelayer, true);
        vm.expectRevert(abi.encodeWithSelector(BoundedAction.BoundedActionUnauthorizedOperator.selector, feedRelayer));
        vm.prank(feedRelayer);
        pets.water(petId);
    }

    /// The holder's revocation of that relayer stops everything it can do.
    function test_HolderRevocationStopsTheApprovedScopedRelayer() public {
        vm.startPrank(holder);
        pets.setApprovalForAll(feedRelayer, true);
        pets.setOperatorRevoked(petId, feedRelayer, true);
        vm.stopPrank();
        assertTrue(pets.isOperatorRevoked(petId, feedRelayer));
        assertEq(_feeds(feedRelayer), 0);
        assertEq(_waters(feedRelayer), 0);
        assertEq(_plays(feedRelayer), 0);
    }

    /// And so does switching every operator off for the pet.
    function test_RevokingAllOperatorsStopsIt() public {
        vm.startPrank(holder);
        pets.setApprovalForAll(feedRelayer, true);
        pets.setAllOperatorsRevoked(petId, true);
        vm.stopPrank();
        assertEq(_feeds(feedRelayer), 0);
        assertEq(_waters(feedRelayer), 0);
    }

    /// The signed path is untouched for an owner or approved account that is
    ///  no operator at all.
    function test_OwnerAndApprovedNonOperatorKeepEveryCareUnbounded() public {
        assertEq(_feeds(holder), 10);
        assertEq(_waters(holder), 10);
        vm.prank(holder);
        pets.approve(friend, petId);
        assertEq(_plays(friend), 10);
    }

    /// What the rule costs, stated: an OWNER that is an operator for one
    ///  care (a relayer key that holds a pet) can no longer give its own pet
    ///  the other two cares at all, and a pet needs all three to live.
    function test_Consequence_AnOwnerThatIsAScopedOperatorCannotGiveItsOwnPetTheOtherCares() public {
        vm.prank(holder);
        pets.transferFrom(holder, feedRelayer, petId);
        assertEq(pets.ownerOf(petId), feedRelayer);
        assertEq(_feeds(feedRelayer), 4);
        assertEq(_waters(feedRelayer), 0);
        assertEq(_plays(feedRelayer), 0);
        vm.warp(vm.getBlockTimestamp() + 3 days + 1);
        assertFalse(pets.isAlive(petId));
    }
}
