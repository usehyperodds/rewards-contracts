// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {StockSettlementLog} from "../src/StockSettlementLog.sol";

interface LogVm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
    function expectRevert() external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
    function expectEmit(bool topic1, bool topic2, bool topic3, bool data, address emitter) external;
    function assume(bool condition) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory logs);

    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }
}

/// Stands in for a Chainlink proxy: the log only checks that the feed address has code.
contract FeedStub {}

/// Deploys through a call, so a constructor revert is caught by expectRevert like any other call.
contract LogDeployer {
    function deploy(address publisher) external returns (address) {
        return address(new StockSettlementLog(publisher));
    }
}

contract StockSettlementLogTest {
    LogVm private constant vm = LogVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant NOW = 1_796_940_000;
    bytes32 private constant NVDA = bytes32("NVDA");

    StockSettlementLog private log;
    address private feed;

    struct Entry {
        uint64 outcome;
        bytes32 symbol;
        int256 strike;
        uint64 priceTime;
        StockSettlementLog.Side side;
        address feed;
        uint80 roundId;
        int256 answer;
        StockSettlementLog.Verdict verdict;
    }

    event Recorded(
        uint64 indexed outcome,
        bytes32 indexed symbol,
        address indexed feed,
        int256 strike,
        uint64 priceTime,
        StockSettlementLog.Side side,
        uint80 roundId,
        int256 answer,
        StockSettlementLog.Verdict verdict
    );

    function setUp() public {
        vm.warp(NOW);
        log = new StockSettlementLog(address(this));
        feed = address(new FeedStub());
    }

    /// NVDA above 132.76 at 2026-12-10 21:00 UTC, settled No; Chainlink read 125.69109766.
    function entry() private view returns (Entry memory) {
        return Entry(
            65_536,
            NVDA,
            132_76000000,
            1_796_936_400,
            StockSettlementLog.Side.No,
            feed,
            18_446_744_073_709_554_757,
            125_69109766,
            StockSettlementLog.Verdict.Agrees
        );
    }

    function submit(Entry memory e) private {
        log.record(e.outcome, e.symbol, e.strike, e.priceTime, e.side, e.feed, e.roundId, e.answer, e.verdict);
    }

    function refuse(Entry memory e, bytes4 selector) private {
        vm.expectRevert(selector);
        submit(e);
        require(log.recordedAt(e.outcome) == 0, "refused record left state");
    }

    function testConstructorSetsPublisher() public {
        LogDeployer deployer = new LogDeployer();
        StockSettlementLog deployed = StockSettlementLog(deployer.deploy(address(0xB0B)));
        require(deployed.publisher() == address(0xB0B), "publisher");
        require(deployed.recordedAt(0) == 0 && deployed.recordedAt(type(uint64).max) == 0, "empty log");
    }

    function testConstructorRejectsZeroPublisher() public {
        LogDeployer deployer = new LogDeployer();
        vm.expectRevert(StockSettlementLog.InvalidPublisher.selector);
        deployer.deploy(address(0));
    }

    function testRecordsOnceAndEmitsEveryField() public {
        Entry memory e = entry();
        vm.expectEmit(true, true, true, true, address(log));
        emit Recorded(e.outcome, e.symbol, e.feed, e.strike, e.priceTime, e.side, e.roundId, e.answer, e.verdict);
        submit(e);
        require(log.recordedAt(e.outcome) == NOW, "recorded at the block's time");
    }

    function testEventTopicsFindTheRecord() public {
        Entry memory e = entry();
        vm.recordLogs();
        submit(e);
        LogVm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 1 && logs[0].emitter == address(log), "one event from the log");
        bytes32[] memory topics = logs[0].topics;
        require(topics.length == 4, "three indexed fields");
        require(topics[0] == Recorded.selector, "event signature");
        require(topics[1] == bytes32(uint256(e.outcome)), "outcome topic");
        require(topics[2] == NVDA, "symbol topic");
        require(topics[3] == bytes32(uint256(uint160(feed))), "feed topic");
        (
            int256 strike,
            uint64 priceTime,
            StockSettlementLog.Side side,
            uint80 roundId,
            int256 answer,
            StockSettlementLog.Verdict verdict
        ) = abi.decode(
            logs[0].data, (int256, uint64, StockSettlementLog.Side, uint80, int256, StockSettlementLog.Verdict)
        );
        require(strike == e.strike && priceTime == e.priceTime && side == e.side, "terms");
        require(roundId == e.roundId && answer == e.answer && verdict == e.verdict, "reading");
    }

    function testRejectsAnyoneButThePublisher() public {
        vm.prank(address(0xBAD));
        refuse(entry(), StockSettlementLog.Unauthorized.selector);
    }

    function testRejectsSecondRecordForTheSameOutcome() public {
        Entry memory e = entry();
        submit(e);
        vm.warp(NOW + 1 days);
        e.verdict = StockSettlementLog.Verdict.TooClose;
        vm.expectRevert(abi.encodeWithSelector(StockSettlementLog.AlreadyRecorded.selector, e.outcome));
        submit(e);
        require(log.recordedAt(e.outcome) == NOW, "first record stands");
    }

    function testRecordsOutcomesZeroAndMax() public {
        Entry memory e = entry();
        e.outcome = 0;
        submit(e);
        e.outcome = type(uint64).max;
        submit(e);
        require(log.recordedAt(0) == NOW && log.recordedAt(type(uint64).max) == NOW, "edge outcomes");
    }

    function testRejectsEmptySymbol() public {
        Entry memory e = entry();
        e.symbol = bytes32(0);
        refuse(e, StockSettlementLog.InvalidSymbol.selector);
    }

    function testRejectsStrikeAtOrBelowZero() public {
        Entry memory e = entry();
        e.strike = 0;
        refuse(e, StockSettlementLog.InvalidStrike.selector);
        e.strike = -1;
        refuse(e, StockSettlementLog.InvalidStrike.selector);
    }

    function testRejectsZeroOrFuturePriceTime() public {
        Entry memory e = entry();
        e.priceTime = 0;
        refuse(e, StockSettlementLog.InvalidPriceTime.selector);
        e.priceTime = uint64(NOW + 1);
        refuse(e, StockSettlementLog.InvalidPriceTime.selector);
        e.priceTime = uint64(NOW);
        submit(e);
    }

    function testRejectsFeedWithoutCode() public {
        Entry memory e = entry();
        e.feed = address(0);
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(0xFEED);
        refuse(e, StockSettlementLog.InvalidFeed.selector);
    }

    function testNoRoundIsOnlyNotCheckableWithoutAnAnswer() public {
        Entry memory e = entry();
        e.roundId = 0;
        e.answer = 0;
        for (uint8 v; v < 3; ++v) {
            e.verdict = StockSettlementLog.Verdict(v);
            refuse(e, StockSettlementLog.InvalidRound.selector);
        }
        e.verdict = StockSettlementLog.Verdict.NotCheckable;
        e.answer = 125_69109766;
        refuse(e, StockSettlementLog.InvalidRound.selector);
        e.answer = 0;
        submit(e);
    }

    function testRoundNeedsAPositiveAnswer() public {
        Entry memory e = entry();
        e.verdict = StockSettlementLog.Verdict.NotCheckable;
        e.answer = 0;
        refuse(e, StockSettlementLog.InvalidRound.selector);
        e.answer = -1;
        refuse(e, StockSettlementLog.InvalidRound.selector);
    }

    function testRejectsVerdictTheNumbersContradict() public {
        Entry memory e = entry();
        e.verdict = StockSettlementLog.Verdict.OtherSide;
        refuse(e, StockSettlementLog.VerdictContradicted.selector);
        e.side = StockSettlementLog.Side.Yes;
        e.verdict = StockSettlementLog.Verdict.Agrees;
        refuse(e, StockSettlementLog.VerdictContradicted.selector);
        e.verdict = StockSettlementLog.Verdict.OtherSide;
        submit(e);
    }

    function testAnswerOnTheStrikeReadsAsNo() public {
        Entry memory e = entry();
        e.answer = e.strike;
        e.side = StockSettlementLog.Side.Yes;
        e.verdict = StockSettlementLog.Verdict.Agrees;
        refuse(e, StockSettlementLog.VerdictContradicted.selector);
        e.side = StockSettlementLog.Side.No;
        submit(e);
    }

    function testTooCloseAndNotCheckableTakeEitherSide() public {
        Entry memory e = entry();
        for (uint64 i; i < 4; ++i) {
            e.outcome = 70_000 + i;
            e.verdict = i < 2 ? StockSettlementLog.Verdict.TooClose : StockSettlementLog.Verdict.NotCheckable;
            e.side = i % 2 == 0 ? StockSettlementLog.Side.Yes : StockSettlementLog.Side.No;
            submit(e);
        }
    }

    function testRejectsSideOrVerdictOutsideTheEnums() public {
        Entry memory e = entry();
        bytes memory good = abi.encodeCall(
            StockSettlementLog.record,
            (e.outcome, e.symbol, e.strike, e.priceTime, e.side, e.feed, e.roundId, e.answer, e.verdict)
        );
        bytes memory badSide = bytes.concat(good);
        bytes memory badVerdict = bytes.concat(good);
        // Words after the selector: side is the fifth argument, verdict the ninth.
        assembly {
            mstore(add(badSide, add(36, mul(4, 32))), 2)
            mstore(add(badVerdict, add(36, mul(8, 32))), 4)
        }
        (bool ok,) = address(log).call(badSide);
        require(!ok, "side 2 accepted");
        (ok,) = address(log).call(badVerdict);
        require(!ok, "verdict 4 accepted");
        require(log.recordedAt(e.outcome) == 0, "nothing recorded");
        (ok,) = address(log).call(good);
        require(ok && log.recordedAt(e.outcome) == NOW, "well-formed call records");
    }

    function testFuzzOnlyThePublisherRecords(address caller, uint64 outcome) public {
        vm.assume(caller != address(this));
        Entry memory e = entry();
        e.outcome = outcome;
        vm.prank(caller);
        refuse(e, StockSettlementLog.Unauthorized.selector);
        submit(e);
        require(log.recordedAt(outcome) == NOW, "publisher records");
    }

    function testFuzzSecondRecordAlwaysRefused(
        uint64 outcome,
        bytes32 symbol,
        int256 strike,
        uint64 priceTime,
        bool yes,
        uint80 roundId,
        int256 answer,
        uint8 verdict,
        uint32 later
    ) public {
        Entry memory first = entry();
        first.outcome = outcome;
        submit(first);

        Entry memory second = Entry(
            outcome,
            symbol,
            strike,
            priceTime,
            yes ? StockSettlementLog.Side.Yes : StockSettlementLog.Side.No,
            feed,
            roundId,
            answer,
            StockSettlementLog.Verdict(verdict % 4)
        );
        vm.warp(NOW + later);
        vm.expectRevert(abi.encodeWithSelector(StockSettlementLog.AlreadyRecorded.selector, outcome));
        submit(second);
        vm.prank(address(0xBAD));
        vm.expectRevert(StockSettlementLog.Unauthorized.selector);
        submit(second);
        require(log.recordedAt(outcome) == NOW, "first record stands");
    }

    function testFuzzOutcomesAreIndependent(uint64 a, uint64 b) public {
        vm.assume(a != b);
        Entry memory e = entry();
        e.outcome = a;
        submit(e);
        require(log.recordedAt(b) == 0, "other outcome untouched");
        e.outcome = b;
        submit(e);
        require(log.recordedAt(a) == NOW && log.recordedAt(b) == NOW, "both recorded");
    }

    function testFuzzVerdictMustMatchTheAnswersSide(int256 strike, int256 answer, bool yes, bool agrees) public {
        vm.assume(strike > 0 && answer > 0);
        Entry memory e = entry();
        e.strike = strike;
        e.answer = answer;
        e.side = yes ? StockSettlementLog.Side.Yes : StockSettlementLog.Side.No;
        e.verdict = agrees ? StockSettlementLog.Verdict.Agrees : StockSettlementLog.Verdict.OtherSide;
        bool sameSide = (answer > strike) == yes;
        if (sameSide != agrees) {
            refuse(e, StockSettlementLog.VerdictContradicted.selector);
            return;
        }
        submit(e);
        require(log.recordedAt(e.outcome) == NOW, "consistent verdict recorded");
    }
}
