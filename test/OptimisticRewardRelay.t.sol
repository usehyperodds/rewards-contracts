// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {OptimisticRewardRelay, IRewardOracle} from "../src/OptimisticRewardRelay.sol";
import {RewardMessage} from "../src/RewardMessage.sol";
import {RewardInputLog} from "../src/RewardInputLog.sol";
import {TestCcipRouter} from "./RewardTransport.t.sol";

interface OptimisticVm {
    function deal(address, uint256) external;
    function warp(uint256) external;
    function chainId(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
}

// Test-only token and oracle; resolving an assertion here deliberately requires no economic security.
contract TestRewardWeth {
    uint8 public constant decimals = 18;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    bool public failTransfer;

    function mint(address account, uint256 amount) external {
        balanceOf[account] += amount;
    }

    function setFailTransfer(bool value) external {
        failTransfer = value;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "test balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        if (failTransfer) return false;
        require(allowance[from][msg.sender] >= amount && balanceOf[from] >= amount, "test allowance or balance");
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract TestRewardOracle is IRewardOracle {
    struct Assertion {
        address asserter;
        uint256 bond;
        uint64 expires;
        bool disputed;
        bool resolved;
        bool truthful;
        bool settled;
    }
    TestRewardWeth public immutable token;
    uint256 public minimum = 0.11 ether;
    mapping(bytes32 => Assertion) public assertions;
    bytes public lastClaim;
    bytes public reentry;
    bool public reentered;
    bool public failAssertion;

    constructor(TestRewardWeth token_) {
        token = token_;
    }

    function getMinimumBond(address) external view returns (uint256) {
        return minimum;
    }

    function setMinimum(uint256 value) external {
        minimum = value;
    }

    function setFailAssertion(bool value) external {
        failAssertion = value;
    }

    function setReentry(bytes calldata value) external {
        reentry = value;
    }

    function assertTruth(
        bytes calldata value,
        address asserter,
        address callback,
        address escalation,
        uint64 liveness,
        address currency,
        uint256 bond,
        bytes32 identifier,
        bytes32 domain
    ) external returns (bytes32 id) {
        require(!failAssertion, "test assertion failure");
        require(callback == address(0) && escalation == address(0) && domain == bytes32(0), "test oracle config");
        require(
            currency == address(token) && identifier == bytes32("ASSERT_TRUTH2") && bond >= minimum, "test parameters"
        );
        id = keccak256(
            abi.encode(value, bond, block.timestamp, liveness, currency, callback, escalation, identifier, msg.sender)
        );
        require(assertions[id].asserter == address(0), "test duplicate assertion");
        require(token.transferFrom(msg.sender, address(this), bond), "test token transfer");
        assertions[id] = Assertion(asserter, bond, uint64(block.timestamp) + liveness, false, false, false, false);
        lastClaim = value;
        if (reentry.length != 0) (reentered,) = msg.sender.call(reentry);
    }

    function dispute(bytes32 id) external {
        assertions[id].disputed = true;
    }

    function resolve(bytes32 id, bool value) external {
        assertions[id].resolved = true;
        assertions[id].truthful = value;
    }

    function settleAndGetAssertionResult(bytes32 id) external returns (bool) {
        Assertion storage value = assertions[id];
        require(value.asserter != address(0), "test unknown assertion");
        if (value.settled) return value.truthful;
        if (value.disputed) {
            require(value.resolved, "test unresolved dispute");
        } else {
            require(block.timestamp >= value.expires, "test liveness");
            value.truthful = true;
        }
        value.settled = true;
        require(token.transfer(value.truthful ? value.asserter : address(1), value.bond), "test refund");
        return value.truthful;
    }
}

contract OptimisticRewardRelayTest {
    OptimisticVm private constant vm = OptimisticVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint64 private constant WEEK = 4 days;
    bytes32 private constant POLICY = keccak256("test-only-payout-policy");
    bytes32 private constant EVIDENCE = 0x293111bfac629082bbaecd68da1ba9736359529bc028df59a5fb264dbffdba09;
    string private constant URI = "https://example.test/evidence.tar";
    address private constant OTHER = address(0xB0B);
    TestRewardWeth private token;
    TestRewardOracle private oracle;
    TestCcipRouter private router;
    RewardInputLog private inputLog;
    OptimisticRewardRelay private relay;

    function setUp() public {
        vm.chainId(8453);
        token = new TestRewardWeth();
        oracle = new TestRewardOracle(token);
        router = new TestCcipRouter();
        inputLog = new RewardInputLog(address(this), POLICY, WEEK);
        vm.warp(WEEK);
        inputLog.publishCard(WEEK, keccak256("test-only-card"), 0, WEEK + 7 days);
        inputLog.accept(WEEK, keccak256("test-only-receipt"), WEEK, WEEK + 7 days);
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
        relay = new OptimisticRewardRelay(config());
        token.mint(address(this), 100 ether);
        token.mint(OTHER, 100 ether);
        token.approve(address(relay), 100 ether);
        vm.prank(OTHER);
        token.approve(address(relay), 100 ether);
        vm.deal(address(this), 1 ether);
    }

    function config() private view returns (OptimisticRewardRelay.Config memory) {
        return OptimisticRewardRelay.Config({
            oracle: address(oracle),
            currency: address(token),
            inputLog: address(inputLog),
            router: address(router),
            destinationSelector: 6180753054346818345,
            destinationChainId: 4663,
            destinationVerifier: address(0x1234),
            vault: address(0x5678),
            policyHash: POLICY,
            rulesHash: sha256("test-only-rules"),
            rulesUri: "https://example.test/rules.txt",
            liveness: 2 days,
            minimumBond: 0.2 ether,
            gasLimit: 200_000
        });
    }

    function report(uint256 amount, bytes32 inputs) private pure returns (bytes memory) {
        return abi.encode(
            RewardMessage.Settlement(
                4663, address(0x5678), POLICY, WEEK, amount == 0 ? bytes32(0) : keccak256("test-root"), amount, inputs
            )
        );
    }

    function report() private pure returns (bytes memory) {
        return report(1 ether, keccak256("test-bundle"));
    }

    function statement(bytes memory value) private pure returns (bytes32) {
        return keccak256(abi.encodePacked(RewardMessage.TYPEHASH, value));
    }

    function propose() private returns (bytes32) {
        return relay.propose(report(), EVIDENCE, URI);
    }

    function testBondedApprovalRefundsProposerAndDispatchesFixedReport() public {
        bytes32 id = propose();
        bytes32 digest = statement(report());
        require(
            token.balanceOf(address(this)) == 99 ether && token.balanceOf(address(oracle)) == 1 ether, "caller bond"
        );
        require(
            token.balanceOf(address(relay)) == 0 && token.allowance(address(relay), address(oracle)) == 0,
            "no escrow residue"
        );
        require(!relay.approved(digest), "no early approval");
        vm.warp(block.timestamp + 2 days);
        vm.prank(OTHER);
        require(relay.finalize(id), "true finalized");
        require(token.balanceOf(address(this)) == 100 ether && token.balanceOf(OTHER) == 100 ether, "direct refund");
        require(relay.approved(digest) && relay.statements(WEEK) == digest, "approval");
        uint256 fee = relay.quote(digest);
        require(relay.dispatch{value: fee}(digest) != bytes32(0), "CCIP");
        require(router.lastSelector() == 6180753054346818345, "selector");
        require(abi.decode(router.lastReceiver(), (address)) == address(0x1234), "fixed destination");
        require(keccak256(router.lastData()) == keccak256(report()), "same vault report");
    }

    function testBondUsesLargestOfTotalFloorAndCurrentOracleMinimum() public {
        require(relay.requiredBond(0) == 0.2 ether, "floor");
        require(relay.requiredBond(1 ether) == 1 ether, "full payout exposure");
        oracle.setMinimum(2 ether);
        require(relay.requiredBond(1 ether) == 2 ether, "updated oracle minimum");
        propose();
        require(token.balanceOf(address(oracle)) == 2 ether, "minimum paid");
    }

    function testFuzzBondCoversAllocationAndFloors(uint128 total, uint128 oracleMinimum) public {
        oracle.setMinimum(oracleMinimum);
        uint256 bond = relay.requiredBond(total);
        require(bond >= total && bond >= oracleMinimum && bond >= 0.2 ether, "bond lower bound");
    }

    function testCannotFinalizeBeforeLivenessOrDuringUnresolvedDispute() public {
        bytes32 id = propose();
        vm.expectRevert();
        relay.finalize(id);
        oracle.dispute(id);
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert();
        relay.finalize(id);
        require(!relay.approved(statement(report())), "still pending");
    }

    function testFalseProposalDoesNotBlockCorrectedOrConcurrentProposal() public {
        bytes32 bad = propose();
        bytes memory corrected = report(2 ether, keccak256("corrected-bundle"));
        bytes32 correctedEvidence = sha256("corrected-evidence");
        vm.prank(OTHER);
        bytes32 good = relay.propose(corrected, correctedEvidence, URI);
        (address asserter,,,,,,) = oracle.assertions(good);
        require(asserter == OTHER, "independent proposer");
        oracle.dispute(bad);
        oracle.resolve(bad, false);
        require(!relay.finalize(bad), "false rejected");
        vm.warp(block.timestamp + 2 days);
        require(relay.finalize(good), "alternative accepted");
        require(relay.statements(WEEK) == statement(corrected), "corrected root");
        require(!relay.finalize(bad), "false finalization idempotent");
    }

    function testConflictingTrueResolutionDoesNotRevertOrReplaceFinalStatement() public {
        bytes32 first = propose();
        bytes32 conflicting = relay.propose(report(2 ether, keccak256("other")), EVIDENCE, URI);
        vm.warp(block.timestamp + 2 days);
        require(relay.finalize(first), "first true");
        require(!relay.finalize(conflicting), "conflict rejected");
        require(!relay.finalize(conflicting), "conflict processed");
        require(relay.statements(WEEK) == statement(report()), "first unchanged");
    }

    function testDirectOracleSettlementCanThenFinalizeAndRepeatSafely() public {
        bytes32 id = propose();
        vm.warp(block.timestamp + 2 days);
        require(oracle.settleAndGetAssertionResult(id), "direct oracle settlement");
        require(relay.finalize(id) && relay.finalize(id), "idempotent relay finalization");
        require(token.balanceOf(address(this)) == 100 ether, "single refund");
    }

    function testExternalAssertionCannotAuthorizeRelay() public {
        token.approve(address(oracle), 1 ether);
        bytes32 id = oracle.assertTruth(
            relay.claim(report(), EVIDENCE, URI),
            address(this),
            address(0),
            address(0),
            2 days,
            address(token),
            1 ether,
            bytes32("ASSERT_TRUTH2"),
            bytes32(0)
        );
        vm.warp(block.timestamp + 2 days);
        oracle.settleAndGetAssertionResult(id);
        vm.expectRevert(OptimisticRewardRelay.InvalidAssertion.selector);
        relay.finalize(id);
    }

    function testDuplicateSameTimestampCannotConsumeAnotherBond() public {
        bytes32 id = propose();
        vm.prank(OTHER);
        vm.expectRevert();
        relay.propose(report(), EVIDENCE, URI);
        require(token.balanceOf(OTHER) == 100 ether, "duplicate rolled back");
        vm.warp(block.timestamp + 2 days);
        require(relay.finalize(id), "original remains usable");
    }

    function testOracleFailureRollsBackBalancesAndAllowances() public {
        oracle.setFailAssertion(true);
        vm.expectRevert();
        propose();
        require(token.balanceOf(address(this)) == 100 ether && token.balanceOf(address(relay)) == 0, "funds rollback");
        require(token.allowance(address(this), address(relay)) == 100 ether, "caller allowance rollback");
        require(token.allowance(address(relay), address(oracle)) == 0, "oracle allowance rollback");
    }

    function testBondTransferFailureRejectsProposal() public {
        token.setFailTransfer(true);
        vm.expectRevert(OptimisticRewardRelay.BondTransferFailed.selector);
        propose();
    }

    function testOracleCannotReenterRelay() public {
        oracle.setReentry(abi.encodeCall(relay.finalize, (bytes32(0))));
        propose();
        require(!oracle.reentered(), "reentry blocked");
    }

    function testClaimBindsReportArchiveHashAndUriSeparately() public view {
        bytes32 original = keccak256(relay.claim(report(), EVIDENCE, URI));
        require(original != keccak256(relay.claim(report(2 ether, keccak256("test-bundle")), EVIDENCE, URI)), "report");
        require(original != keccak256(relay.claim(report(), sha256("different archive"), URI)), "archive hash");
        require(original != keccak256(relay.claim(report(), EVIDENCE, "ipfs://bafytest/evidence.tar")), "URI");
    }

    function testClaimBindsLogAddressHeadCountAndRules() public {
        bytes32 original = keccak256(relay.claim(report(), EVIDENCE, URI));
        vm.warp(WEEK);
        RewardInputLog otherLog = new RewardInputLog(address(this), POLICY, WEEK);
        otherLog.publishCard(WEEK, keccak256("test-only-card"), 0, WEEK + 7 days);
        otherLog.accept(WEEK, keccak256("test-only-receipt"), WEEK, WEEK + 7 days);
        OptimisticRewardRelay.Config memory value = config();
        value.inputLog = address(otherLog);
        OptimisticRewardRelay other = new OptimisticRewardRelay(value);
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
        bytes32 otherClaim = keccak256(other.claim(report(), EVIDENCE, URI));
        require(otherClaim != original, "log address");
        vm.warp(WEEK + 1);
        otherLog.accept(WEEK, keccak256("second test receipt"), WEEK, WEEK + 7 days);
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
        require(otherClaim != keccak256(other.claim(report(), EVIDENCE, URI)), "head and count");
        value = config();
        value.rulesHash = sha256("other test rules");
        other = new OptimisticRewardRelay(value);
        require(original != keccak256(other.claim(report(), EVIDENCE, URI)), "rules digest");
    }

    function testMissingCardCannotBeProposed() public {
        RewardInputLog empty = new RewardInputLog(address(this), POLICY, WEEK);
        OptimisticRewardRelay.Config memory value = config();
        value.inputLog = address(empty);
        OptimisticRewardRelay other = new OptimisticRewardRelay(value);
        vm.expectRevert(OptimisticRewardRelay.MissingCard.selector);
        other.propose(report(), EVIDENCE, URI);
    }

    function testWrongDomainAndPrematureReportRejected() public {
        bytes memory wrong = report();
        wrong[31] ^= 0x01;
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        relay.propose(wrong, EVIDENCE, URI);
        vm.warp(uint256(WEEK) + 7 days + 6 hours - 1);
        vm.expectRevert(RewardMessage.WeekNotEnded.selector);
        propose();
    }

    function testChangedChainDisablesProposalsFinalizationAndDispatch() public {
        bytes32 id = propose();
        vm.chainId(8454);
        vm.expectRevert(OptimisticRewardRelay.WrongChain.selector);
        propose();
        vm.expectRevert(OptimisticRewardRelay.WrongChain.selector);
        relay.finalize(id);
        vm.expectRevert(OptimisticRewardRelay.WrongChain.selector);
        relay.dispatch(statement(report()));
    }

    function testRejectsEmptyEvidenceHashAndMalformedUris() public {
        vm.expectRevert(OptimisticRewardRelay.InvalidEvidence.selector);
        relay.propose(report(), bytes32(0), URI);
        string[8] memory bad = [
            "",
            "http://example.test/a",
            "https://",
            "https:///a",
            "https://x/a\nclaim=true",
            "https://user@example.test/a",
            "https://x/a#fragment",
            "file:///tmp/archive"
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(OptimisticRewardRelay.InvalidUri.selector);
            relay.propose(report(), EVIDENCE, bad[i]);
        }
        vm.expectRevert(OptimisticRewardRelay.InvalidUri.selector);
        relay.propose(report(), EVIDENCE, string(abi.encodePacked("https://x/", new bytes(512))));
    }

    function testOnlyCallerValueCanPayExactDispatchFee() public {
        bytes32 id = propose();
        vm.warp(block.timestamp + 2 days);
        relay.finalize(id);
        vm.deal(address(relay), 10 ether);
        vm.expectRevert(abi.encodeWithSelector(OptimisticRewardRelay.IncorrectFee.selector, 0.01 ether, 0));
        relay.dispatch(statement(report()));
        vm.expectRevert(abi.encodeWithSelector(OptimisticRewardRelay.IncorrectFee.selector, 0.01 ether, 0.02 ether));
        relay.dispatch{value: 0.02 ether}(statement(report()));
        relay.dispatch{value: 0.01 ether}(statement(report()));
        require(address(relay).balance == 10 ether, "no forced ETH spent");
    }

    function testPendingAndRejectedCannotDispatch() public {
        bytes32 id = propose();
        vm.expectRevert(OptimisticRewardRelay.UnapprovedSettlement.selector);
        relay.quote(statement(report()));
        oracle.dispute(id);
        oracle.resolve(id, false);
        relay.finalize(id);
        vm.expectRevert(OptimisticRewardRelay.UnapprovedSettlement.selector);
        relay.dispatch(statement(report()));
    }

    function testConstructorRejectsShortWindowWrongLogPolicyAndChain() public {
        OptimisticRewardRelay.Config memory value = config();
        value.liveness = 1 days - 1;
        vm.expectRevert(OptimisticRewardRelay.InvalidConfig.selector);
        new OptimisticRewardRelay(value);
        value = config();
        value.inputLog = address(new RewardInputLog(address(this), bytes32(uint256(1)), WEEK));
        vm.expectRevert(OptimisticRewardRelay.InvalidConfig.selector);
        new OptimisticRewardRelay(value);
        value = config();
        vm.chainId(8454);
        vm.expectRevert(OptimisticRewardRelay.InvalidConfig.selector);
        new OptimisticRewardRelay(value);
    }

    function testNoAdminCanAlterRulesOrWithdraw() public {
        vm.deal(address(relay), 1 ether);
        (bool changed,) =
            address(relay).call(abi.encodeWithSignature("setRules(bytes32,string)", bytes32(uint256(1)), URI));
        (bool withdrawn,) =
            address(relay).call(abi.encodeWithSignature("withdraw(address,uint256)", address(this), 1 ether));
        require(!changed && !withdrawn && address(relay).balance == 1 ether, "no privileged mutation");
    }
}
