// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {OptimisticRewardRelay} from "../src/OptimisticRewardRelay.sol";
import {RewardMessage} from "../src/RewardMessage.sol";
import {RewardInputLog} from "../src/RewardInputLog.sol";

interface OptimisticForkVm {
    function createSelectFork(string calldata rpcUrl, uint256 blockNumber) external returns (uint256);
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory);
    function skip(bool) external;
    function deal(address, uint256) external;
    function warp(uint256) external;
    function expectRevert() external;
}

interface ForkRewardWeth {
    function deposit() external payable;
    function approve(address spender, uint256 amount) external returns (bool);
    function allowance(address owner, address spender) external view returns (uint256);
    function balanceOf(address holder) external view returns (uint256);
}

interface ForkRewardIdentifiers {
    function isIdentifierSupported(bytes32 identifier) external view returns (bool);
}

interface ForkRewardOracle {
    function getMinimumBond(address currency) external view returns (uint256);
    function getAssertionResult(bytes32 assertionId) external view returns (bool);
    function defaultIdentifier() external view returns (bytes32);
}

/// @dev All assertions and ETH exist only in the local fork. Test archives/rules are intentionally not production evidence.
contract OptimisticRewardRelayForkTest {
    OptimisticForkVm private constant vm = OptimisticForkVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant BLOCK = 66_621_831;
    address private constant ORACLE = 0x2aBf1Bd76655de80eDB3086114315Eec75AF500c;
    address private constant WETH = 0x4200000000000000000000000000000000000006;
    address private constant ROUTER = 0x881e3A65B4d4a04dD529061dd0071cf975F58bCD;
    address private constant IDENTIFIERS = 0xAd517D72B9Cd31F578197D5e903d041B88c69795;
    bytes32 private constant POLICY = keccak256("fork-only-test-policy");

    function setUp() public {
        string memory rpcUrl = vm.envOr("REWARDS_BASE_FORK_RPC", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpcUrl, BLOCK);
        require(block.chainid == 8453 && block.number == BLOCK, "pinned Base fork");
    }

    function testCurrentIdentifierAndWethBondConfiguration() public view {
        require(
            ForkRewardIdentifiers(IDENTIFIERS).isIdentifierSupported(bytes32("ASSERT_TRUTH2")), "current identifier"
        );
        require(
            !ForkRewardIdentifiers(IDENTIFIERS).isIdentifierSupported(bytes32("ASSERT_TRUTH")), "deprecated identifier"
        );
        require(ForkRewardOracle(ORACLE).defaultIdentifier() == bytes32("ASSERT_TRUTH"), "unsafe default remains");
        require(ForkRewardOracle(ORACLE).getMinimumBond(WETH) == 0.11 ether, "cached WETH bond");
    }

    function testUndisputedFixtureResolvesOnActualOracleAndRefundsWeth() public {
        uint256 forkTime = block.timestamp;
        uint64 week = uint64((forkTime + 3 days) / 7 days * 7 days - 3 days - 7 days);
        vm.warp(week);
        RewardInputLog inputLog = new RewardInputLog(address(this), POLICY, week);
        inputLog.publishCard(week, keccak256("fork-only-card"), 0, week + 7 days);
        inputLog.accept(week, keccak256("fork-only-forecast"), week, week + 7 days);
        vm.warp(forkTime);
        OptimisticRewardRelay relay = new OptimisticRewardRelay(
            OptimisticRewardRelay.Config({
                oracle: ORACLE,
                currency: WETH,
                inputLog: address(inputLog),
                router: ROUTER,
                destinationSelector: 6180753054346818345,
                destinationChainId: 4663,
                destinationVerifier: address(0x1234),
                vault: address(0x5678),
                policyHash: POLICY,
                rulesHash: sha256("fork-only-rules"),
                rulesUri: "https://example.test/fork-only-rules.txt",
                liveness: 2 days,
                minimumBond: 0.2 ether,
                gasLimit: 200_000
            })
        );
        bytes memory report = abi.encode(
            RewardMessage.Settlement({
                chainId: 4663,
                vault: address(0x5678),
                policyHash: POLICY,
                week: week,
                root: keccak256("fork-only-root"),
                total: 1 ether,
                inputsHash: keccak256("fork-only-bundle")
            })
        );
        bytes32 digest = keccak256(abi.encodePacked(RewardMessage.TYPEHASH, report));
        vm.deal(address(this), 1 ether);
        ForkRewardWeth(WETH).deposit{value: 1 ether}();
        require(ForkRewardWeth(WETH).approve(address(relay), 1 ether), "approve caller-funded bond");
        bytes32 id = relay.propose(report, sha256("fork-only-evidence"), "https://example.test/fork-only-evidence.tar");
        require(id != bytes32(0) && !relay.approved(digest), "pending assertion");
        require(ForkRewardWeth(WETH).balanceOf(address(this)) == 0, "bond pulled");
        require(ForkRewardWeth(WETH).balanceOf(address(relay)) == 0, "no relay escrow");
        require(ForkRewardWeth(WETH).allowance(address(relay), ORACLE) == 0, "no residual approval");
        vm.expectRevert();
        relay.finalize(id);
        vm.warp(forkTime + 2 days);
        require(relay.finalize(id) && ForkRewardOracle(ORACLE).getAssertionResult(id), "undisputed settlement");
        require(relay.approved(digest) && relay.statements(week) == digest, "fixed report approved");
        require(ForkRewardWeth(WETH).balanceOf(address(this)) == 1 ether, "bond returned to proposer");
        require(relay.finalize(id), "repeat finalization");
    }
}
