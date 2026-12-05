// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {RewardsVault, IRewardSettlement} from "../src/RewardsVault.sol";

interface AccountingVm {
    function deal(address account, uint256 balance) external;
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
}

contract AccountingSettlement is IRewardSettlement {
    bytes32 public constant policyHash = keccak256("accounting-test-policy");
    bytes32 private approved;

    function approve(bytes32 statement) external {
        approved = statement;
    }

    function verify(bytes32 statement, bytes calldata) external view returns (bool) {
        return statement == approved;
    }
}

contract SettlementCallback {
    RewardsVault public immutable vault;
    uint64 public immutable week;
    bytes32 public immutable root;
    bytes32 public immutable inputsHash;
    uint256 public immutable total;
    bool public reentered;
    bytes4 public refusal;

    constructor(RewardsVault vault_, uint64 week_, bytes32 root_, uint256 total_, bytes32 inputsHash_) {
        vault = vault_;
        week = week_;
        root = root_;
        total = total_;
        inputsHash = inputsHash_;
    }

    receive() external payable {
        bytes memory result;
        (reentered, result) = address(vault).call(abi.encodeCall(vault.settle, (week, root, total, inputsHash, "")));
        refusal = bytes4(result);
    }
}

// These deliberately unsafe test contracts demonstrate why verifier runtime hashes cannot establish immutability.
contract ProxySettlement {
    address public implementation;

    constructor(address implementation_) {
        implementation = implementation_;
    }

    function upgrade(address implementation_) external {
        implementation = implementation_;
    }

    fallback() external {
        address target = implementation;
        assembly {
            calldatacopy(0, 0, calldatasize())
            let success := delegatecall(gas(), target, 0, calldatasize(), 0, 0)
            returndatacopy(0, 0, returndatasize())
            if iszero(success) { revert(0, returndatasize()) }
            return(0, returndatasize())
        }
    }
}

contract RejectingSettlement is IRewardSettlement {
    bytes32 public constant policyHash = keccak256("proxy-test-policy");

    function verify(bytes32, bytes calldata) external pure returns (bool) {
        return false;
    }
}

contract AcceptingSettlement is IRewardSettlement {
    bytes32 public constant policyHash = keccak256("proxy-test-policy");

    function verify(bytes32, bytes calldata) external pure returns (bool) {
        return true;
    }
}

contract RewardsVaultAccountingTest {
    AccountingVm private constant vm = AccountingVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 private constant WEEK = 4 days;
    bytes32 private constant INPUTS = keccak256("accounting-test-inputs");
    address payable private constant ALICE = payable(address(0xA11CE));
    address payable private constant BOB = payable(address(0xB0B));
    AccountingSettlement private verifier;
    RewardsVault private vault;

    function setUp() public {
        verifier = new AccountingSettlement();
        vault = new RewardsVault(address(verifier), verifier.policyHash(), WEEK);
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
    }

    function testFuzzOutstandingClaimsAcrossRoundsRemainFullyFunded(uint96 seed) public {
        uint256 funding = uint256(seed) % 100 ether + 1 ether;
        vm.deal(address(vault), funding);
        uint256[4] memory aliceAmounts;
        uint256[4] memory bobAmounts;
        uint256 allocated;
        uint256 paid;

        for (uint256 i; i < 4; ++i) {
            uint64 week = WEEK + uint64(i * 7 days);
            vm.warp(uint256(week) + 7 days + 6 hours);
            uint256 total = uint256(keccak256(abi.encode(seed, i))) % (vault.available() / 2) + 2;
            aliceAmounts[i] = total / 2;
            bobAmounts[i] = total - aliceAmounts[i];
            bytes32 alice = vault.leaf(week, ALICE, aliceAmounts[i]);
            bytes32 bob = vault.leaf(week, BOB, bobAmounts[i]);
            bytes32 root = _root(alice, bob);
            verifier.approve(vault.statement(week, root, total, INPUTS));
            vault.settle(week, root, total, INPUTS, "");
            allocated += total;

            bytes32[] memory proof = new bytes32[](1);
            proof[0] = bob;
            vault.claim(week, ALICE, aliceAmounts[i], proof);
            paid += aliceAmounts[i];
            require(vault.totalAllocated() == allocated && vault.totalPaid() == paid, "totals");
            require(vault.reserved() == allocated - paid, "liabilities");
            require(vault.available() == funding - allocated, "unallocated");
            require(address(vault).balance == funding - paid, "balance");
        }

        for (uint256 i = 4; i > 0; --i) {
            uint64 week = WEEK + uint64((i - 1) * 7 days);
            bytes32[] memory proof = new bytes32[](1);
            proof[0] = vault.leaf(week, ALICE, aliceAmounts[i - 1]);
            vault.claim(week, BOB, bobAmounts[i - 1], proof);
        }
        require(vault.totalPaid() == allocated && vault.reserved() == 0, "all claims");
        require(address(vault).balance + ALICE.balance + BOB.balance == funding, "conservation");
    }

    function testRecipientCannotSettleAnotherRoundDuringClaim() public {
        vm.deal(address(vault), 10 ether);
        uint64 next = WEEK + uint64(7 days);
        bytes32 nextRoot = vault.leaf(next, BOB, 2 ether);
        SettlementCallback recipient = new SettlementCallback(vault, next, nextRoot, 2 ether, INPUTS);
        bytes32 root = vault.leaf(WEEK, address(recipient), 1 ether);
        verifier.approve(vault.statement(WEEK, root, 1 ether, INPUTS));
        vault.settle(WEEK, root, 1 ether, INPUTS, "");
        vm.warp(uint256(next) + 7 days + 6 hours);
        verifier.approve(vault.statement(next, nextRoot, 2 ether, INPUTS));

        vault.claim(WEEK, payable(address(recipient)), 1 ether, new bytes32[](0));
        require(!recipient.reentered() && recipient.refusal() == RewardsVault.ReentrantCall.selector, "reentry");
        require(vault.nextWeek() == next && vault.totalAllocated() == 1 ether, "unchanged round");
        vault.settle(next, nextRoot, 2 ether, INPUTS, "");
        require(vault.reserved() == 2 ether && vault.available() == 7 ether, "subsequent settlement");
    }

    function testProxyUpgradeIsNotDetectedByRuntimeCodeHash() public {
        RejectingSettlement rejecting = new RejectingSettlement();
        ProxySettlement proxy = new ProxySettlement(address(rejecting));
        RewardsVault proxied = new RewardsVault(address(proxy), rejecting.policyHash(), WEEK);
        vm.deal(address(proxied), 1 ether);
        bytes32 root = proxied.leaf(WEEK, ALICE, 1 ether);
        bytes32 codeHash = address(proxy).codehash;
        vm.expectRevert(RewardsVault.InvalidProof.selector);
        proxied.settle(WEEK, root, 1 ether, INPUTS, "");

        proxy.upgrade(address(new AcceptingSettlement()));
        require(address(proxy).codehash == codeHash && codeHash == proxied.verifierCodeHash(), "same runtime");
        proxied.settle(WEEK, root, 1 ether, INPUTS, "");
        proxied.claim(WEEK, ALICE, 1 ether, new bytes32[](0));
        require(ALICE.balance == 1 ether, "proxy changed settlement authority");
    }

    function _root(bytes32 a, bytes32 b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }
}
