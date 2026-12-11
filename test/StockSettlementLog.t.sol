// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IChainlinkFeed, StockSettlementLog} from "../src/StockSettlementLog.sol";

interface LogVm {
    function prank(address sender) external;
    function warp(uint256 timestamp) external;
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

/// A Chainlink proxy's round reads: an unknown round answers zeros, as Robinhood Chain's proxies do, unless
/// `reverting` is set.
contract MockFeed {
    struct Round {
        uint80 id;
        int256 answer;
        uint256 updatedAt;
    }

    uint8 public decimals = 8;
    bool public reverting;
    mapping(uint80 => Round) private rounds;

    function setRound(uint80 roundId, int256 answer, uint256 updatedAt) external {
        rounds[roundId] = Round(roundId, answer, updatedAt);
    }

    function setRoundAs(uint80 roundId, uint80 id, int256 answer, uint256 updatedAt) external {
        rounds[roundId] = Round(id, answer, updatedAt);
    }

    function setDecimals(uint8 d) external {
        decimals = d;
    }

    function setReverting(bool on) external {
        reverting = on;
    }

    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80) {
        require(!reverting, "No data present");
        Round memory r = rounds[roundId];
        return (r.id, r.answer, r.updatedAt, r.updatedAt, r.id);
    }
}

/// Has code but none of a feed's functions.
contract NotAFeed {}

/// Answers every call with nothing: the call succeeds, and there is nothing to decode.
contract Silent {
    fallback() external {}
}

/// A feed whose decimals do not fit a uint8.
contract MalformedFeed {
    function decimals() external pure returns (uint256) {
        return 300;
    }
}

/// Reports 8 decimals and answers every round with 64 bytes, too short to decode.
contract ShortRounds {
    function decimals() external pure returns (uint8) {
        return 8;
    }

    fallback() external {
        assembly {
            mstore(0, 1)
            return(0, 64)
        }
    }
}

/// Reverts every call with one word, as long as a decimals answer.
contract RevertsWithAWord {
    fallback() external {
        assembly {
            mstore(0, 8)
            revert(0, 32)
        }
    }
}

/// Answers every call with two words: decimals that decode, followed by a word too many.
contract LongDecimals {
    fallback() external {
        assembly {
            mstore(0, 8)
            mstore(32, 0)
            return(0, 64)
        }
    }
}

/// Reports 8 decimals and refuses every round, with revert data shaped like a round written at time 1.
contract RevertsWithARound {
    function decimals() external pure returns (uint8) {
        return 8;
    }

    function getRoundData(uint80 roundId) external pure returns (uint80, int256, uint256, uint256, uint80) {
        bytes memory round = abi.encode(roundId, int256(1), uint256(1), uint256(1), roundId);
        assembly {
            revert(add(round, 32), mload(round))
        }
    }
}

/// Reports 8 decimals and answers every round with a well-formed round one byte short of five words.
contract AlmostRounds {
    function decimals() external pure returns (uint8) {
        return 8;
    }

    fallback() external {
        assembly {
            let id := calldataload(4)
            mstore(0, id)
            mstore(32, 1)
            mstore(64, 1)
            mstore(96, 1)
            mstore(128, id)
            return(0, 159)
        }
    }
}

/// Has one round and refuses every other id, as a proxy can past a phase's latest round.
contract OneRound {
    uint80 private immutable id;
    int256 private immutable answer;
    uint256 private immutable at;

    constructor(uint80 id_, int256 answer_, uint256 at_) {
        id = id_;
        answer = answer_;
        at = at_;
    }

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80) {
        require(roundId == id, "No data present");
        return (id, answer, at, at, id);
    }
}

/// Returns each field of a round as set, so startedAt and answeredInRound can differ from updatedAt and the id.
contract FullRounds {
    struct Round {
        uint80 id;
        int256 answer;
        uint256 startedAt;
        uint256 updatedAt;
        uint80 answeredInRound;
    }

    mapping(uint80 => Round) private rounds;

    function decimals() external pure returns (uint8) {
        return 8;
    }

    function setRound(uint80 roundId, Round calldata round) external {
        rounds[roundId] = round;
    }

    function getRoundData(uint80 roundId) external view returns (uint80, int256, uint256, uint256, uint80) {
        Round memory r = rounds[roundId];
        return (r.id, r.answer, r.startedAt, r.updatedAt, r.answeredInRound);
    }
}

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
    uint80 private constant ROUND = 18_446_744_073_709_554_757;
    int256 private constant ANSWER = 125_69109766;
    uint64 private constant PRICE_TIME = 1_796_936_400;

    StockSettlementLog private log;
    MockFeed private feed;

    struct Entry {
        uint64 outcome;
        bytes32 symbol;
        int256 strike;
        uint64 priceTime;
        StockSettlementLog.Side side;
        address feed;
        uint80 roundId;
        StockSettlementLog.Verdict verdict;
    }

    event Recorded(
        uint64 indexed outcome,
        bytes32 indexed symbol,
        address indexed feed,
        int256 strike,
        uint8 decimals,
        uint64 priceTime,
        StockSettlementLog.Side side,
        uint80 roundId,
        int256 answer,
        StockSettlementLog.Verdict verdict
    );

    function setUp() public {
        vm.warp(NOW);
        log = new StockSettlementLog(address(this));
        feed = new MockFeed();
        // NVDA's round in effect at Dec 10 21:00 UTC, written 122 s before, and the one after it.
        feed.setRound(ROUND, ANSWER, PRICE_TIME - 122);
        feed.setRound(ROUND + 1, 124_92966740, PRICE_TIME + 1348);
    }

    /// Outcome 65536, "NVDA above 132.76 at Dec 10 21:00 UTC", settled No; Chainlink read 125.69109766.
    function entry() private view returns (Entry memory) {
        return Entry(
            65_536,
            NVDA,
            132_76000000,
            PRICE_TIME,
            StockSettlementLog.Side.No,
            address(feed),
            ROUND,
            StockSettlementLog.Verdict.Agrees
        );
    }

    function submit(Entry memory e) private {
        log.record(e.outcome, e.symbol, e.strike, e.priceTime, e.side, e.feed, e.roundId, e.verdict);
    }

    function refuse(Entry memory e, bytes4 selector) private {
        vm.expectRevert(selector);
        submit(e);
    }

    /// Records `e`, checking every emitted field and that the market cannot be recorded again.
    function recordVerbatim(Entry memory e, int256 answer) private {
        vm.expectEmit(true, true, true, true, address(log));
        emit Recorded(
            e.outcome,
            e.symbol,
            e.feed,
            e.strike,
            IChainlinkFeed(e.feed).decimals(),
            e.priceTime,
            e.side,
            e.roundId,
            answer,
            e.verdict
        );
        submit(e);
        require(log.recordedAt(e.outcome) == block.timestamp, "recorded at the block's time");
        vm.expectRevert(abi.encodeWithSelector(StockSettlementLog.AlreadyRecorded.selector, e.outcome));
        submit(e);
    }

    function testConstructorSetsPublisher() public {
        LogDeployer deployer = new LogDeployer();
        StockSettlementLog deployed = StockSettlementLog(deployer.deploy(address(0xB0B)));
        require(deployed.publisher() == address(0xB0B), "publisher");
    }

    function testConstructorRejectsZeroPublisher() public {
        LogDeployer deployer = new LogDeployer();
        vm.expectRevert(StockSettlementLog.InvalidPublisher.selector);
        deployer.deploy(address(0));
    }

    function testRecordsOnceWithTheFeedsAnswerAndDecimals() public {
        recordVerbatim(entry(), ANSWER);
        require(log.recordedAt(65_536) == NOW, "recorded at");
    }

    function testEventTopicsFindTheRecord() public {
        Entry memory e = entry();
        vm.recordLogs();
        submit(e);
        LogVm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 1 && logs[0].emitter == address(log), "one event from the log");
        bytes32[] memory topics = logs[0].topics;
        require(topics.length == 4, "three indexed fields");
        require(
            topics[0] == keccak256("Recorded(uint64,bytes32,address,int256,uint8,uint64,uint8,uint80,int256,uint8)"),
            "event signature"
        );
        require(topics[1] == bytes32(uint256(e.outcome)), "outcome topic");
        require(topics[2] == NVDA, "symbol topic");
        require(topics[3] == bytes32(uint256(uint160(address(feed)))), "feed topic");
    }

    function testSideAndVerdictKeepTheirDocumentedNumbers() public {
        Entry memory e = entry();
        // The README and the deploy script's sample send these as plain numbers: side 1 is No, verdict 0 agrees.
        bytes memory call = abi.encodeWithSelector(
            StockSettlementLog.record.selector,
            e.outcome,
            e.symbol,
            e.strike,
            e.priceTime,
            uint8(1),
            e.feed,
            e.roundId,
            uint8(0)
        );
        vm.recordLogs();
        (bool ok,) = address(log).call(call);
        require(ok, "numbered call records");
        LogVm.Log[] memory logs = vm.getRecordedLogs();
        (,,, uint8 side,,, uint8 verdict) =
            abi.decode(logs[0].data, (int256, uint8, uint64, uint8, uint80, int256, uint8));
        require(side == 1 && verdict == 0, "No and agrees on the wire");
        require(
            uint8(StockSettlementLog.Side.Yes) == 0 && uint8(StockSettlementLog.Verdict.OtherSide) == 1
                && uint8(StockSettlementLog.Verdict.TooClose) == 2
                && uint8(StockSettlementLog.Verdict.NotCheckable) == 3,
            "documented numbers"
        );
    }

    function testEveryVerdictIsRecordedOnceAsGiven() public {
        Entry memory e = entry();
        e.outcome = 80_001;
        e.side = StockSettlementLog.Side.Yes;
        e.verdict = StockSettlementLog.Verdict.OtherSide;
        recordVerbatim(e, ANSWER);
        e.outcome = 80_002;
        e.verdict = StockSettlementLog.Verdict.TooClose;
        recordVerbatim(e, ANSWER);
        e.outcome = 80_003;
        e.side = StockSettlementLog.Side.No;
        e.verdict = StockSettlementLog.Verdict.NotCheckable;
        recordVerbatim(e, ANSWER);
        e.outcome = 80_004;
        e.roundId = 0;
        recordVerbatim(e, 0);
    }

    function testRejectsAnyoneButThePublisher() public {
        vm.prank(address(0xBAD));
        refuse(entry(), StockSettlementLog.Unauthorized.selector);
        require(log.recordedAt(65_536) == 0, "not recorded");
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
        recordVerbatim(e, ANSWER);
        e.outcome = type(uint64).max;
        recordVerbatim(e, ANSWER);
    }

    function testSmallestValidValuesRecord() public {
        uint80 first = uint80(1 << 64) | 1;
        feed.setRound(first, 1, 1);
        Entry memory e = entry();
        e.symbol = bytes32("A");
        e.strike = 1;
        e.priceTime = 1;
        e.roundId = first;
        e.verdict = StockSettlementLog.Verdict.Agrees;
        e.side = StockSettlementLog.Side.No;
        recordVerbatim(e, 1);
    }

    function testRejectsSymbolsThatAreNotLeftAlignedTickers() public {
        Entry memory e = entry();
        bytes32[9] memory bad = [
            bytes32(0),
            bytes32("nvda"),
            bytes32("xyz:NVDA"),
            bytes32("NV DA"),
            bytes32(uint256(uint32(bytes4("NVDA")))),
            bytes32(abi.encodePacked(bytes2("NV"), bytes1(0), bytes2("DA"))),
            bytes32("NVDA\n"),
            bytes32("..."),
            bytes32("1NVDA")
        ];
        for (uint256 i; i < bad.length; ++i) {
            e.symbol = bad[i];
            refuse(e, StockSettlementLog.InvalidSymbol.selector);
        }
        e.symbol = bytes32("BRK.B");
        recordVerbatim(e, ANSWER);
        e.outcome = 1;
        e.symbol = bytes32("ABCDEFGHIJKLMNOPQRSTUVWXYZ012345");
        recordVerbatim(e, ANSWER);
    }

    function testRejectsStrikeAtOrBelowZero() public {
        Entry memory e = entry();
        e.strike = 0;
        refuse(e, StockSettlementLog.InvalidStrike.selector);
        e.strike = -1;
        refuse(e, StockSettlementLog.InvalidStrike.selector);
        e.strike = type(int256).min;
        refuse(e, StockSettlementLog.InvalidStrike.selector);
    }

    function testRejectsZeroOrFuturePriceTime() public {
        Entry memory e = entry();
        e.priceTime = 0;
        refuse(e, StockSettlementLog.InvalidPriceTime.selector);
        e.priceTime = uint64(NOW + 1);
        refuse(e, StockSettlementLog.InvalidPriceTime.selector);
        e.priceTime = uint64(NOW);
        e.roundId = ROUND + 1;
        recordVerbatim(e, 124_92966740);
    }

    function testRejectsFeedWithoutItsFunctions() public {
        Entry memory e = entry();
        e.feed = address(0);
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(0xFEED);
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(new NotAFeed());
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(new Silent());
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(new MalformedFeed());
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(0x01);
        refuse(e, StockSettlementLog.InvalidFeed.selector);
    }

    function testRejectsRoundsThatDoNotDecode() public {
        Entry memory e = entry();
        e.feed = address(new ShortRounds());
        refuse(e, StockSettlementLog.InvalidRound.selector);
    }

    function testRejectsRoundIdsWithoutAPhase() public {
        Entry memory e = entry();
        e.roundId = 3141;
        feed.setRound(3141, ANSWER, PRICE_TIME - 1);
        refuse(e, StockSettlementLog.InvalidRound.selector);
    }

    function testRecordsTheFeedsDecimals() public {
        feed.setDecimals(18);
        Entry memory e = entry();
        e.strike = 132_760000000000000000;
        e.verdict = StockSettlementLog.Verdict.TooClose;
        recordVerbatim(e, ANSWER);
    }

    function testNoRoundIsOnlyNotCheckable() public {
        Entry memory e = entry();
        e.roundId = 0;
        for (uint8 v; v < 3; ++v) {
            e.verdict = StockSettlementLog.Verdict(v);
            refuse(e, StockSettlementLog.InvalidRound.selector);
        }
        e.verdict = StockSettlementLog.Verdict.NotCheckable;
        recordVerbatim(e, 0);
    }

    function testRejectsRoundsTheFeedDoesNotHave() public {
        Entry memory e = entry();
        e.roundId = ROUND + 2;
        refuse(e, StockSettlementLog.InvalidRound.selector);
        feed.setRoundAs(ROUND + 2, ROUND, ANSWER, PRICE_TIME - 122);
        refuse(e, StockSettlementLog.InvalidRound.selector);
        feed.setRound(ROUND + 2, ANSWER, 0);
        refuse(e, StockSettlementLog.InvalidRound.selector);
        feed.setReverting(true);
        e.roundId = ROUND;
        refuse(e, StockSettlementLog.InvalidRound.selector);
    }

    function testRejectsRoundsWithoutAPositiveAnswer() public {
        Entry memory e = entry();
        e.verdict = StockSettlementLog.Verdict.NotCheckable;
        feed.setRound(ROUND, 0, PRICE_TIME - 122);
        refuse(e, StockSettlementLog.InvalidRound.selector);
        feed.setRound(ROUND, -1, PRICE_TIME - 122);
        refuse(e, StockSettlementLog.InvalidRound.selector);
    }

    function testRoundMustBeInEffectAtThePriceTime() public {
        Entry memory e = entry();
        feed.setRound(ROUND, ANSWER, PRICE_TIME + 1);
        refuse(e, StockSettlementLog.RoundNotInEffect.selector);
        feed.setRound(ROUND, ANSWER, PRICE_TIME);
        feed.setRound(ROUND + 1, ANSWER, PRICE_TIME);
        refuse(e, StockSettlementLog.RoundNotInEffect.selector);
        feed.setRound(ROUND + 1, ANSWER, PRICE_TIME + 1);
        recordVerbatim(e, ANSWER);
    }

    function testLatestRoundIsInEffect() public {
        Entry memory e = entry();
        feed.setRound(ROUND + 1, 0, 0);
        recordVerbatim(e, ANSWER);
    }

    function testTickerRuleAtItsEdges() public {
        Entry memory e = entry();
        bytes32[11] memory bad = [
            bytes32("@NVDA"),
            bytes32("[NVDA"),
            bytes32("NV@A"),
            bytes32("NV[A"),
            bytes32("NV/A"),
            bytes32("NV:A"),
            bytes32("NV-A"),
            bytes32("Nvda"),
            bytes32("ABCDEFGHIJKLMNOPQRSTUVWXYZ01234a"),
            bytes32(abi.encodePacked(bytes2("NV"), bytes1(0), bytes1("D"))),
            bytes32("NVDA") | bytes32(uint256(1))
        ];
        for (uint256 i; i < bad.length; ++i) {
            e.symbol = bad[i];
            refuse(e, StockSettlementLog.InvalidSymbol.selector);
        }
        bytes32[3] memory good = [bytes32("Z"), bytes32("Z9.0"), bytes32("AZ09")];
        for (uint256 i; i < good.length; ++i) {
            e.outcome = uint64(100 + i);
            e.symbol = good[i];
            recordVerbatim(e, ANSWER);
        }
    }

    function testDecimalsMustBeOneWordThatFitsAUint8() public {
        Entry memory e = entry();
        e.feed = address(new RevertsWithAWord());
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        e.feed = address(new LongDecimals());
        refuse(e, StockSettlementLog.InvalidFeed.selector);
        feed.setDecimals(255);
        e.feed = address(feed);
        recordVerbatim(e, ANSWER);
    }

    function testRejectsRoundIdsBelowTheFirstPhase() public {
        Entry memory e = entry();
        uint80[2] memory ids = [uint80(1 << 63) | 3141, uint80(type(uint64).max)];
        for (uint256 i; i < ids.length; ++i) {
            e.roundId = ids[i];
            feed.setRound(ids[i], ANSWER, PRICE_TIME - 1);
            refuse(e, StockSettlementLog.InvalidRound.selector);
        }
    }

    function testRoundReadsThatFailOrFallShortAreNotRounds() public {
        Entry memory e = entry();
        e.feed = address(new RevertsWithARound());
        refuse(e, StockSettlementLog.InvalidRound.selector);
        e.feed = address(new AlmostRounds());
        refuse(e, StockSettlementLog.InvalidRound.selector);
    }

    function testLatestRoundIsInEffectWhenTheNextReadReverts() public {
        Entry memory e = entry();
        e.feed = address(new OneRound(ROUND, ANSWER, PRICE_TIME - 122));
        recordVerbatim(e, ANSWER);
    }

    function testReadsTheRoundsIdAndUpdatedAt() public {
        FullRounds full = new FullRounds();
        Entry memory e = entry();
        e.feed = address(full);
        // Started before the price time but written after it: not in effect.
        full.setRound(ROUND, FullRounds.Round(ROUND, ANSWER, PRICE_TIME - 10, PRICE_TIME + 5, ROUND));
        refuse(e, StockSettlementLog.RoundNotInEffect.selector);
        // Written before it, with a stale answeredInRound; the next round started before it and was written after.
        full.setRound(ROUND, FullRounds.Round(ROUND, ANSWER, PRICE_TIME - 130, PRICE_TIME - 122, ROUND - 1));
        full.setRound(
            ROUND + 1, FullRounds.Round(ROUND + 1, 124_92966740, PRICE_TIME - 1, PRICE_TIME + 1348, ROUND + 1)
        );
        recordVerbatim(e, ANSWER);
    }

    function testRejectsTheLastPossibleRoundId() public {
        Entry memory e = entry();
        e.roundId = type(uint80).max;
        feed.setRound(type(uint80).max, ANSWER, PRICE_TIME - 1);
        vm.expectRevert(abi.encodeWithSignature("Panic(uint256)", 0x11));
        submit(e);
    }

    function testRejectsVerdictTheNumbersContradict() public {
        Entry memory e = entry();
        e.verdict = StockSettlementLog.Verdict.OtherSide;
        refuse(e, StockSettlementLog.VerdictContradicted.selector);
        e.side = StockSettlementLog.Side.Yes;
        e.verdict = StockSettlementLog.Verdict.Agrees;
        refuse(e, StockSettlementLog.VerdictContradicted.selector);
        e.verdict = StockSettlementLog.Verdict.OtherSide;
        recordVerbatim(e, ANSWER);
    }

    function testAnswerOnTheStrikeReadsAsNo() public {
        Entry memory e = entry();
        e.strike = ANSWER;
        e.side = StockSettlementLog.Side.Yes;
        e.verdict = StockSettlementLog.Verdict.Agrees;
        refuse(e, StockSettlementLog.VerdictContradicted.selector);
        e.side = StockSettlementLog.Side.No;
        recordVerbatim(e, ANSWER);
    }

    function testRejectsSideOrVerdictOutsideTheEnums() public {
        Entry memory e = entry();
        bytes memory good = abi.encodeCall(
            StockSettlementLog.record,
            (e.outcome, e.symbol, e.strike, e.priceTime, e.side, e.feed, e.roundId, e.verdict)
        );
        bytes memory badSide = bytes.concat(good);
        bytes memory badVerdict = bytes.concat(good);
        // Words after the selector: side is the fifth argument, verdict the eighth.
        assembly {
            mstore(add(badSide, add(36, mul(4, 32))), 2)
            mstore(add(badVerdict, add(36, mul(7, 32))), 4)
        }
        (bool ok,) = address(log).call(badSide);
        require(!ok, "side 2 accepted");
        (ok,) = address(log).call(badVerdict);
        require(!ok, "verdict 4 accepted");
        (ok,) = address(log).call(good);
        require(ok && log.recordedAt(e.outcome) == NOW, "well-formed call records");
    }

    function testFuzzOnlyThePublisherRecords(address caller, uint64 outcome) public {
        vm.assume(caller != address(this));
        Entry memory e = entry();
        e.outcome = outcome;
        vm.prank(caller);
        refuse(e, StockSettlementLog.Unauthorized.selector);
        require(log.recordedAt(outcome) == 0, "not recorded");
        recordVerbatim(e, ANSWER);
    }

    function testFuzzOutcomesAreIndependent(uint64 a, uint64 b) public {
        vm.assume(a != b);
        Entry memory e = entry();
        e.outcome = a;
        recordVerbatim(e, ANSWER);
        require(log.recordedAt(b) == 0, "other outcome untouched");
        e.outcome = b;
        recordVerbatim(e, ANSWER);
    }

    function testFuzzSecondRecordAlwaysRefused(
        uint64 outcome,
        int256 strike,
        bool yes,
        uint8 verdict,
        bool noRound,
        uint32 later
    ) public {
        Entry memory first = entry();
        first.outcome = outcome;
        submit(first);

        // A second record that would go through on its own, for another market.
        Entry memory second = consistent(outcome, strike, yes, verdict, noRound);
        vm.warp(NOW + later);
        vm.expectRevert(abi.encodeWithSelector(StockSettlementLog.AlreadyRecorded.selector, outcome));
        submit(second);
        vm.prank(address(0xBAD));
        vm.expectRevert(StockSettlementLog.Unauthorized.selector);
        submit(second);
        require(log.recordedAt(outcome) == NOW, "first record stands");
        unchecked {
            second.outcome = outcome + 1;
        }
        submit(second);
        require(log.recordedAt(second.outcome) == NOW + later, "the same record for a fresh market goes through");
    }

    function testFuzzConsistentRecordsAreFinalAndVerbatim(
        uint64 outcome,
        int256 strike,
        bool yes,
        uint8 verdict,
        bool noRound
    ) public {
        recordVerbatim(consistent(outcome, strike, yes, verdict, noRound), noRound ? int256(0) : ANSWER);
    }

    function testFuzzVerdictMustMatchTheAnswersSide(int40 offset, bool yes, bool agrees) public {
        Entry memory e = entry();
        // Strikes around the answer, where the rule decides.
        e.strike = ANSWER + offset;
        vm.assume(e.strike > 0);
        e.side = yes ? StockSettlementLog.Side.Yes : StockSettlementLog.Side.No;
        e.verdict = agrees ? StockSettlementLog.Verdict.Agrees : StockSettlementLog.Verdict.OtherSide;
        if (((ANSWER > e.strike) == yes) != agrees) {
            refuse(e, StockSettlementLog.VerdictContradicted.selector);
            return;
        }
        recordVerbatim(e, ANSWER);
    }

    function testFuzzTickerRule(bytes32 symbol) public {
        Entry memory e = entry();
        e.symbol = symbol;
        if (!ticker(symbol)) {
            refuse(e, StockSettlementLog.InvalidSymbol.selector);
            return;
        }
        recordVerbatim(e, ANSWER);
    }

    function testFuzzTickerRuleOnTickerShapes(uint8 length, uint256 seed) public {
        bytes memory text = new bytes(1 + length % 32);
        bytes memory alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.";
        for (uint256 i; i < text.length; ++i) {
            // The first character is a letter: 26 of the alphabet's 37.
            uint256 range = i == 0 ? 26 : alphabet.length;
            text[i] = alphabet[uint256(keccak256(abi.encode(seed, i))) % range];
        }
        Entry memory e = entry();
        e.symbol = bytes32(text);
        recordVerbatim(e, ANSWER);
    }

    /// A record the contract takes: the verdict follows the answer's side for Agrees and OtherSide, and a missing
    /// round is only NotCheckable.
    function consistent(uint64 outcome, int256 strike, bool yes, uint8 verdict, bool noRound)
        private
        view
        returns (Entry memory e)
    {
        e = entry();
        e.outcome = outcome;
        e.strike = strike > 0 ? strike : ANSWER;
        e.side = yes ? StockSettlementLog.Side.Yes : StockSettlementLog.Side.No;
        if (noRound) {
            e.roundId = 0;
            e.verdict = StockSettlementLog.Verdict.NotCheckable;
            return e;
        }
        e.verdict = StockSettlementLog.Verdict(verdict % 4);
        if (e.verdict == StockSettlementLog.Verdict.Agrees || e.verdict == StockSettlementLog.Verdict.OtherSide) {
            bool sameSide = (ANSWER > e.strike) == yes;
            e.verdict = sameSide ? StockSettlementLog.Verdict.Agrees : StockSettlementLog.Verdict.OtherSide;
        }
    }

    /// The README's rule, written apart from the contract's.
    function ticker(bytes32 symbol) private pure returns (bool) {
        if (uint8(symbol[0]) < 65 || uint8(symbol[0]) > 90) return false;
        uint256 n;
        while (n < 32 && symbol[n] != 0) {
            bytes1 c = symbol[n];
            bool ok = (uint8(c) >= 65 && uint8(c) <= 90) || (uint8(c) >= 48 && uint8(c) <= 57) || uint8(c) == 46;
            if (!ok) return false;
            ++n;
        }
        for (uint256 i = n; i < 32; ++i) {
            if (symbol[i] != 0) return false;
        }
        return true;
    }
}
