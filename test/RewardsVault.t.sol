// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {RewardsVault, IRewardSettlement} from "../src/RewardsVault.sol";

interface VaultVm {
    function deal(address, uint256) external;
    function warp(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function etch(address, bytes calldata) external;
    function chainId(uint256) external;
}

// Test-only verifier: it deliberately has the arbitrary-allocation authority production must exclude.
contract TestSettlement is IRewardSettlement {
    bytes32 public constant policyHash = keccak256("payout-v3-test-policy");
    bytes32 public approved;

    function approve(bytes32 value) external {
        approved = value;
    }

    function verify(bytes32 value, bytes calldata) external view returns (bool) {
        return value == approved;
    }
}

contract RejectReward {
    receive() external payable {
        revert();
    }
}

contract ReenterReward {
    RewardsVault public immutable vault;
    uint64 public immutable week;
    bool public reentered;

    constructor(RewardsVault vault_, uint64 week_) {
        vault = vault_;
        week = week_;
    }

    receive() external payable {
        (reentered,) = address(vault)
            .call(abi.encodeCall(vault.claim, (week, payable(address(this)), msg.value, new bytes32[](0))));
    }
}

contract RewardsVaultTest {
    VaultVm private constant vm = VaultVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 private constant WEEK = 4 days;
    bytes32 private constant INPUTS = keccak256("authenticated-inputs");
    address payable private constant ALICE = payable(address(0xA11CE));
    address payable private constant BOB = payable(address(0xB0B));
    TestSettlement private verifier;
    RewardsVault private vault;

    function setUp() public {
        verifier = new TestSettlement();
        vault = new RewardsVault(address(verifier), verifier.policyHash(), WEEK);
        vm.deal(address(vault), 10 ether);
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
    }

    function approve(uint64 week, bytes32 root, uint256 total) private {
        verifier.approve(vault.statement(week, root, total, INPUTS));
    }

    function settleOne(address holder, uint256 amount) private {
        bytes32 root = vault.leaf(WEEK, holder, amount);
        approve(WEEK, root, amount);
        vault.settle(WEEK, root, amount, INPUTS, "");
    }

    function testRejectsMissingVerifier() public {
        bytes32 policy = verifier.policyHash();
        vm.expectRevert(RewardsVault.InvalidVerifier.selector);
        new RewardsVault(address(0x1234), policy, WEEK);
    }

    function testRejectsDifferentPolicy() public {
        vm.expectRevert(RewardsVault.InvalidPolicy.selector);
        new RewardsVault(address(verifier), keccak256("different"), WEEK);
    }

    function testRejectsNonMonday() public {
        bytes32 policy = verifier.policyHash();
        vm.expectRevert(RewardsVault.InvalidWeek.selector);
        new RewardsVault(address(verifier), policy, WEEK + 1);
    }

    function testRejectsSettlementBeforeWeeklyWait() public {
        vm.warp(uint256(WEEK) + 7 days + 6 hours - 1);
        approve(WEEK, bytes32(0), 0);
        vm.expectRevert(RewardsVault.WeekNotEnded.selector);
        vault.settle(WEEK, bytes32(0), 0, INPUTS, "");
    }

    function testRejectsUnverifiedAllocation() public {
        bytes32 root = vault.leaf(WEEK, ALICE, 1 ether);
        vm.expectRevert(RewardsVault.InvalidProof.selector);
        vault.settle(WEEK, root, 1 ether, INPUTS, "");
    }

    function testRejectsChangedVerifierCode() public {
        approve(WEEK, bytes32(0), 0);
        vm.etch(address(verifier), hex"00");
        vm.expectRevert(RewardsVault.InvalidVerifier.selector);
        vault.settle(WEEK, bytes32(0), 0, INPUTS, "");
    }

    function testRejectsSkippedWeek() public {
        vm.expectRevert(RewardsVault.InvalidWeek.selector);
        vault.settle(WEEK + uint64(7 days), bytes32(0), 0, INPUTS, "");
    }

    function testFinalizedRootCannotChange() public {
        settleOne(ALICE, 1 ether);
        bytes32 root = vault.leaf(WEEK, BOB, 2 ether);
        approve(WEEK, root, 2 ether);
        vm.expectRevert(RewardsVault.InvalidWeek.selector);
        vault.settle(WEEK, root, 2 ether, INPUTS, "");
    }

    function testCannotRedirectRelayedClaim() public {
        settleOne(ALICE, 1 ether);
        vm.expectRevert(RewardsVault.InvalidProof.selector);
        vault.claim(WEEK, BOB, 1 ether, new bytes32[](0));
        vm.prank(BOB);
        vault.claim(WEEK, ALICE, 1 ether, new bytes32[](0));
        require(ALICE.balance == 1 ether && BOB.balance == 0);
        require(vault.reserved() == 0 && vault.available() == 9 ether);
    }

    function testCannotIncreaseClaimAmount() public {
        settleOne(ALICE, 1 ether);
        vm.expectRevert(RewardsVault.InvalidProof.selector);
        vault.claim(WEEK, ALICE, 2 ether, new bytes32[](0));
    }

    function testCannotClaimTwice() public {
        settleOne(ALICE, 1 ether);
        vault.claim(WEEK, ALICE, 1 ether, new bytes32[](0));
        vm.expectRevert(RewardsVault.AlreadyClaimed.selector);
        vault.claim(WEEK, ALICE, 1 ether, new bytes32[](0));
    }

    function testClaimBoundToWeek() public {
        settleOne(ALICE, 1 ether);
        vm.expectRevert(RewardsVault.InvalidProof.selector);
        vault.claim(WEEK + uint64(7 days), ALICE, 1 ether, new bytes32[](0));
    }

    function testStatementAndLeafBoundToChainAndVault() public {
        RewardsVault other = new RewardsVault(address(verifier), verifier.policyHash(), WEEK);
        bytes32 root = vault.leaf(WEEK, ALICE, 1 ether);
        bytes32 digest = vault.statement(WEEK, root, 1 ether, INPUTS);
        require(digest != other.statement(WEEK, root, 1 ether, INPUTS));
        require(root != other.leaf(WEEK, ALICE, 1 ether));
        vm.chainId(block.chainid + 1);
        require(root != vault.leaf(WEEK, ALICE, 1 ether));
        require(digest != vault.statement(WEEK, root, 1 ether, INPUTS));
    }

    function testUnclaimedRewardsCannotFundAnotherWeek() public {
        settleOne(ALICE, 7 ether);
        vm.warp(uint256(WEEK) + 14 days + 6 hours);
        uint64 next = WEEK + uint64(7 days);
        bytes32 root = vault.leaf(next, BOB, 4 ether);
        approve(next, root, 4 ether);
        vm.expectRevert(RewardsVault.InsufficientFunds.selector);
        vault.settle(next, root, 4 ether, INPUTS, "");
        require(vault.reserved() == 7 ether && vault.available() == 3 ether);
    }

    function testRolledWeekKeepsReserve() public {
        approve(WEEK, bytes32(0), 0);
        vault.settle(WEEK, bytes32(0), 0, INPUTS, "");
        require(vault.available() == 10 ether && vault.reserved() == 0);
        require(vault.nextWeek() == WEEK + uint64(7 days));
    }

    function testRejectsInconsistentEmptyAllocation() public {
        vm.expectRevert(RewardsVault.InvalidAllocation.selector);
        vault.settle(WEEK, bytes32(0), 1, INPUTS, "");
        vm.expectRevert(RewardsVault.InvalidAllocation.selector);
        vault.settle(WEEK, bytes32(uint256(1)), 0, INPUTS, "");
        vm.expectRevert(RewardsVault.InvalidAllocation.selector);
        vault.settle(WEEK, bytes32(0), 0, bytes32(0), "");
    }

    function testRefusingHolderDoesNotLoseClaimOrBlockOthers() public {
        RejectReward rejecter = new RejectReward();
        bytes32 a = vault.leaf(WEEK, address(rejecter), 1 ether);
        bytes32 b = vault.leaf(WEEK, ALICE, 2 ether);
        bytes32 root = a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
        approve(WEEK, root, 3 ether);
        vault.settle(WEEK, root, 3 ether, INPUTS, "");
        bytes32[] memory proof = new bytes32[](1);
        proof[0] = b;
        vm.expectRevert(RewardsVault.TransferFailed.selector);
        vault.claim(WEEK, payable(address(rejecter)), 1 ether, proof);
        require(!vault.claimed(WEEK, address(rejecter)) && vault.totalPaid() == 0);
        proof[0] = a;
        vault.claim(WEEK, ALICE, 2 ether, proof);
        require(ALICE.balance == 2 ether && vault.reserved() == 1 ether);
    }

    function testReentrantHolderCannotClaimAgain() public {
        ReenterReward receiver = new ReenterReward(vault, WEEK);
        settleOne(address(receiver), 1 ether);
        vault.claim(WEEK, payable(address(receiver)), 1 ether, new bytes32[](0));
        require(!receiver.reentered() && address(receiver).balance == 1 ether);
        require(vault.totalPaid() == 1 ether);
    }

    function testClaimCannotExceedRoundBudgetEvenWithBadVerifier() public {
        bytes32 root = vault.leaf(WEEK, ALICE, 2 ether);
        approve(WEEK, root, 1 ether);
        vault.settle(WEEK, root, 1 ether, INPUTS, "");
        vm.expectRevert(RewardsVault.InvalidAllocation.selector);
        vault.claim(WEEK, ALICE, 2 ether, new bytes32[](0));
    }

    function testNoAdminWithdrawalOrUpgrade() public {
        (bool withdrew,) = address(vault).call(abi.encodeWithSignature("withdraw(address,uint256)", BOB, 10 ether));
        (bool upgraded,) = address(vault).call(abi.encodeWithSignature("upgradeTo(address)", BOB));
        (bool changed,) = address(vault).call(abi.encodeWithSignature("setVerifier(address)", BOB));
        require(!withdrew && !upgraded && !changed);
        require(address(vault).balance == 10 ether);
    }

    function testFuzzClaimConservesFunds(uint96 raw) public {
        uint256 amount = uint256(raw) % 10 ether + 1;
        settleOne(ALICE, amount);
        vault.claim(WEEK, ALICE, amount, new bytes32[](0));
        require(address(vault).balance + ALICE.balance == 10 ether);
        require(vault.totalAllocated() == vault.totalPaid());
        require(vault.reserved() == 0);
    }
}
