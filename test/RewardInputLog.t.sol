// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {RewardInputLog} from "../src/RewardInputLog.sol";

interface InputLogVm {
    function warp(uint256) external;
    function prank(address) external;
    function chainId(uint256) external;
    function expectRevert(bytes4) external;
}

contract RewardInputLogTest {
    InputLogVm private constant vm = InputLogVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 private constant WEEK = 4 days;
    bytes32 private constant POLICY = keccak256("test-policy");
    bytes32 private constant CARD = keccak256("test-card");
    RewardInputLog private inputLog;

    function setUp() public {
        vm.warp(WEEK);
        inputLog = new RewardInputLog(address(this), POLICY, WEEK);
    }

    function testOnlyPublisherCanPublishAndAccept() public {
        vm.prank(address(0xBAD));
        vm.expectRevert(RewardInputLog.Unauthorized.selector);
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        vm.prank(address(0xBAD));
        vm.expectRevert(RewardInputLog.Unauthorized.selector);
        inputLog.accept(WEEK, bytes32(uint256(1)), 0, type(uint64).max);
    }

    function testCardCannotBeReplaced() public {
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        vm.expectRevert(RewardInputLog.CardAlreadyPublished.selector);
        inputLog.publishCard(WEEK, keccak256("replacement"), 0, type(uint64).max);
        (bytes32 cardHash, bytes32 head, uint64 count) = inputLog.rounds(WEEK);
        require(cardHash == CARD && head == bytes32(0) && count == 0, "original card");
    }

    function testNoReceiptsBeforeCardPublication() public {
        vm.expectRevert(RewardInputLog.CardNotPublished.selector);
        inputLog.accept(WEEK, bytes32(uint256(1)), 0, type(uint64).max);
    }

    function testQueuedReceiptCannotBeIncludedOutsideItsWindow() public {
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        bytes32 receipt = keccak256("queued batch");
        vm.expectRevert(RewardInputLog.OutsideAcceptanceWindow.selector);
        inputLog.accept(WEEK, receipt, WEEK + 1, WEEK + 3);
        vm.warp(WEEK + 3);
        vm.expectRevert(RewardInputLog.OutsideAcceptanceWindow.selector);
        inputLog.accept(WEEK, receipt, WEEK + 1, WEEK + 3);
        (, bytes32 head, uint64 count) = inputLog.rounds(WEEK);
        require(head == bytes32(0) && count == 0 && !inputLog.recorded(WEEK, receipt), "no poisoned log");
        vm.warp(WEEK + 1);
        require(inputLog.accept(WEEK, receipt, WEEK + 1, WEEK + 3) == 1, "inclusive start");
    }

    function testDelayedCardCannotViolateItsMinimumLeadTime() public {
        vm.warp(WEEK + 20);
        vm.expectRevert(RewardInputLog.OutsideAcceptanceWindow.selector);
        inputLog.publishCard(WEEK, CARD, 0, WEEK + 20);
        (bytes32 cardHash,,) = inputLog.rounds(WEEK);
        require(cardHash == bytes32(0), "expired card was not published");
        inputLog.publishCard(WEEK, CARD, 0, WEEK + 21);
        (cardHash,,) = inputLog.rounds(WEEK);
        require(cardHash == CARD, "valid card published");
    }

    function testCardCannotBeIncludedBeforeItsDeclaredPreparationTime() public {
        vm.expectRevert(RewardInputLog.OutsideAcceptanceWindow.selector);
        inputLog.publishCard(WEEK, CARD, WEEK + 5, WEEK + 20);
        (bytes32 cardHash, bytes32 head, uint64 count) = inputLog.rounds(WEEK);
        require(cardHash == bytes32(0) && head == bytes32(0) && count == 0, "early card changed state");
        vm.warp(WEEK + 5);
        inputLog.publishCard(WEEK, CARD, WEEK + 5, WEEK + 20);
        (cardHash,,) = inputLog.rounds(WEEK);
        require(cardHash == CARD, "inclusive preparation time");
    }

    function testCutoffCannotBeIncludedBeforeItsDeclaredObservationTime() public {
        inputLog.publishCard(WEEK, CARD, WEEK, WEEK + 7 days);
        bytes32 receipt = keccak256("earlier forecast");
        inputLog.accept(WEEK, receipt, WEEK, WEEK + 7 days);
        (, bytes32 beforeHead,) = inputLog.rounds(WEEK);
        bytes32 update = keccak256("future-clock cutoff");
        vm.expectRevert(RewardInputLog.OutsideAcceptanceWindow.selector);
        inputLog.updateCutoffs(WEEK, update, WEEK + 5);
        (, bytes32 head, uint64 count) = inputLog.rounds(WEEK);
        require(head == beforeHead && count == 1 && !inputLog.recorded(WEEK, update), "early update changed state");
        vm.warp(WEEK + 5);
        require(inputLog.updateCutoffs(WEEK, update, WEEK + 5) == 2, "inclusive observation time");
        (, head, count) = inputLog.rounds(WEEK);
        require(
            count == 2 && head == keccak256(abi.encode(beforeHead, uint64(2), uint8(1), update, uint256(WEEK + 5))),
            "actual inclusion time committed"
        );
    }

    function testNoZeroCardOrReceipt() public {
        vm.expectRevert(RewardInputLog.InvalidHash.selector);
        inputLog.publishCard(WEEK, bytes32(0), 0, type(uint64).max);
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        vm.expectRevert(RewardInputLog.InvalidHash.selector);
        inputLog.accept(WEEK, bytes32(0), 0, type(uint64).max);
    }

    function testReceiptOrderAndTimestampAreCommitted() public {
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        bytes32 first = keccak256("first");
        bytes32 second = keccak256("second");
        require(inputLog.accept(WEEK, first, 0, type(uint64).max) == 1, "first sequence");
        bytes32 firstHead = keccak256(abi.encode(bytes32(0), uint64(1), uint8(0), first, uint256(WEEK)));
        vm.warp(WEEK + 1);
        require(inputLog.accept(WEEK, second, 0, type(uint64).max) == 2, "second sequence");
        (, bytes32 head, uint64 count) = inputLog.rounds(WEEK);
        require(
            head == keccak256(abi.encode(firstHead, uint64(2), uint8(0), second, uint256(WEEK + 1))), "ordered head"
        );
        require(count == 2 && inputLog.recorded(WEEK, first) && inputLog.recorded(WEEK, second), "complete log");
        vm.expectRevert(RewardInputLog.DuplicateReceipt.selector);
        inputLog.accept(WEEK, first, 0, type(uint64).max);
        (, bytes32 unchanged, uint64 sameCount) = inputLog.rounds(WEEK);
        require(unchanged == head && sameCount == count, "duplicate cannot change history");
    }

    function testCutoffChangesShareTheAcceptanceSequence() public {
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        bytes32 receipt = keccak256("earlier accepted batch");
        inputLog.accept(WEEK, receipt, 0, type(uint64).max);
        (, bytes32 beforeHead,) = inputLog.rounds(WEEK);
        bytes32 update = keccak256("shorter cutoff");
        require(inputLog.updateCutoffs(WEEK, update, 0) == 2, "ordered after acceptance");
        (, bytes32 head, uint64 count) = inputLog.rounds(WEEK);
        require(count == 2 && inputLog.recorded(WEEK, receipt), "earlier receipt retained");
        require(head == keccak256(abi.encode(beforeHead, uint64(2), uint8(1), update, uint256(WEEK))), "kind bound");
        vm.prank(address(0xBAD));
        vm.expectRevert(RewardInputLog.Unauthorized.selector);
        inputLog.updateCutoffs(WEEK, keccak256("unauthorized"), 0);
        vm.warp(WEEK + 7 days);
        vm.expectRevert(RewardInputLog.OutsideWeek.selector);
        inputLog.updateCutoffs(WEEK, keccak256("late"), 0);
    }

    function testWeekClosesWithoutPublisherAction() public {
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        vm.warp(WEEK + 7 days - 1);
        inputLog.accept(WEEK, keccak256("last"), 0, type(uint64).max);
        vm.warp(WEEK + 7 days);
        vm.expectRevert(RewardInputLog.OutsideWeek.selector);
        inputLog.accept(WEEK, keccak256("late"), 0, type(uint64).max);
        (,, uint64 count) = inputLog.rounds(WEEK);
        require(count == 1, "final count");
        inputLog.publishCard(WEEK + 7 days, CARD, 0, type(uint64).max);
        require(inputLog.accept(WEEK + 7 days, keccak256("last"), 0, type(uint64).max) == 1, "new week independent");
    }

    function testNoBackdatedFutureOrMisalignedWeek() public {
        vm.warp(WEEK - 1);
        vm.expectRevert(RewardInputLog.OutsideWeek.selector);
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
        vm.warp(WEEK + 1);
        vm.expectRevert(RewardInputLog.OutsideWeek.selector);
        inputLog.publishCard(WEEK + 1, CARD, 0, type(uint64).max);
        vm.expectRevert(RewardInputLog.OutsideWeek.selector);
        inputLog.publishCard(0, CARD, 0, type(uint64).max);
        vm.expectRevert(RewardInputLog.OutsideWeek.selector);
        inputLog.publishCard(WEEK + 7 days, CARD, 0, type(uint64).max);
    }

    function testRejectsWrongChain() public {
        vm.chainId(block.chainid + 1);
        vm.expectRevert(RewardInputLog.WrongChain.selector);
        inputLog.publishCard(WEEK, CARD, 0, type(uint64).max);
    }

    function testCommitmentBindsSignatureSaltPolicyAndDeployment() public {
        bytes32 digest = keccak256("signed batch");
        bytes32 salt = keccak256("private salt");
        bytes memory signature = hex"1234";
        bytes32 value = inputLog.receiptHash(digest, signature, salt);
        require(value != inputLog.receiptHash(digest, hex"1235", salt), "signature bound");
        require(value != inputLog.receiptHash(digest, signature, bytes32(0)), "salt bound");
        RewardInputLog other = new RewardInputLog(address(this), POLICY, WEEK);
        require(value != other.receiptHash(digest, signature, salt), "deployment bound");
        require(
            value
                == keccak256(
                    abi.encode(
                        inputLog.RECEIPT_TYPEHASH(),
                        block.chainid,
                        address(inputLog),
                        POLICY,
                        digest,
                        keccak256(signature),
                        salt
                    )
                ),
            "published encoding"
        );
    }

    function testRejectsInvalidConfiguration() public {
        vm.expectRevert(RewardInputLog.InvalidConfig.selector);
        new RewardInputLog(address(0), POLICY, WEEK);
        vm.expectRevert(RewardInputLog.InvalidConfig.selector);
        new RewardInputLog(address(this), bytes32(0), WEEK);
        vm.expectRevert(RewardInputLog.InvalidConfig.selector);
        new RewardInputLog(address(this), POLICY, 0);
        vm.expectRevert(RewardInputLog.InvalidConfig.selector);
        new RewardInputLog(address(this), POLICY, WEEK + 1);
    }
}
