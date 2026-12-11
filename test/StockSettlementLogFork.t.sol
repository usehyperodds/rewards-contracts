// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {ChainlinkFeed, StockSettlementLog} from "../src/StockSettlementLog.sol";

interface LogForkVm {
    function createSelectFork(string calldata rpcUrl) external returns (uint256);
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory);
    function skip(bool skipTest) external;
    function prank(address sender) external;
    function addr(uint256 privateKey) external returns (address);
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory logs);

    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }
}

interface FeedDescription {
    function description() external view returns (string memory);
}

/// Records four HIP-4 stock markets that settled in December 2026 on a Robinhood Chain fork, one for each way a
/// check reads, then reads each record's round back from the live feed, as anyone checking the log would.
/// @dev Runs at the RPC's latest block; rounds stay readable through the proxy, so any later block works. The
/// publisher is a fresh key: anvil's default accounts carry EIP-7702 delegations on chain 4663.
contract StockSettlementLogForkTest {
    LogForkVm private constant vm = LogForkVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant NVDA_FEED = 0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15;
    address private constant SPCX_FEED = 0xB265810950ba6c5C0Ff821c9963014a56fD8Bffb;

    StockSettlementLog private log;
    address private publisher;

    struct Settled {
        uint64 outcome;
        bytes32 symbol;
        int256 strike;
        uint64 priceTime;
        StockSettlementLog.Side side;
        address feed;
        uint80 roundId;
        StockSettlementLog.Verdict verdict;
        /// What Hyperodds' check read; the contract reads it again from the feed.
        int256 answer;
    }

    function setUp() public {
        string memory rpcUrl = vm.envOr("REWARDS_FORK_RPC", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpcUrl);
        require(block.chainid == 4663, "Robinhood Chain");
        publisher = vm.addr(uint256(keccak256("stock settlement log fork publisher")));
        require(publisher.code.length == 0 && publisher.balance == 0, "fresh publisher");
        log = new StockSettlementLog(publisher);
    }

    /// Outcome's "NVDA above 132.76 at Dec 10 21:00 UTC", settled No: Chainlink agrees.
    function nvdaAgrees() private pure returns (Settled memory) {
        return Settled(
            65_536,
            bytes32("NVDA"),
            132_76000000,
            1_796_936_400,
            StockSettlementLog.Side.No,
            NVDA_FEED,
            18_446_744_073_709_554_757,
            StockSettlementLog.Verdict.Agrees,
            125_69109766
        );
    }

    /// Outcome's "SPCX above 137.95 at Dec 10 21:00 UTC", settled Yes: Chainlink agrees.
    function spcxAgrees() private pure returns (Settled memory) {
        return Settled(
            65_540,
            bytes32("SPCX"),
            137_95000000,
            1_796_936_400,
            StockSettlementLog.Side.Yes,
            SPCX_FEED,
            18_446_744_073_709_557_081,
            StockSettlementLog.Verdict.Agrees,
            139_39420000
        );
    }

    /// Outcome's "NVDA above 130.88 at Dec 8 21:00 UTC", settled No: the strike sat 0.4% from Chainlink's answer.
    function nvdaTooClose() private pure returns (Settled memory) {
        return Settled(
            62_945,
            bytes32("NVDA"),
            130_88000000,
            1_796_763_600,
            StockSettlementLog.Side.No,
            NVDA_FEED,
            18_446_744_073_709_554_630,
            StockSettlementLog.Verdict.TooClose,
            130_36487687
        );
    }

    /// Outcome's "NVDA above 139.01 at Dec 5 21:00 UTC", a Saturday, settled No: the feed held Friday's close.
    function nvdaClosed() private pure returns (Settled memory) {
        return Settled(
            58_892,
            bytes32("NVDA"),
            139_01000000,
            1_796_504_400,
            StockSettlementLog.Side.No,
            NVDA_FEED,
            18_446_744_073_709_554_538,
            StockSettlementLog.Verdict.NotCheckable,
            134_36238578
        );
    }

    function submit(Settled memory s) private {
        vm.prank(publisher);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.verdict);
    }

    /// What a reader does with a record: read the round on its feed, check the answer, and check that the round was
    /// the one in effect at the price time.
    function verify(LogForkVm.Log memory entry, Settled memory expected) private view {
        require(entry.emitter == address(log) && entry.topics.length == 4, "a Recorded event");
        require(uint64(uint256(entry.topics[1])) == expected.outcome, "outcome");
        require(entry.topics[2] == expected.symbol, "symbol");
        ChainlinkFeed feed = ChainlinkFeed(address(uint160(uint256(entry.topics[3]))));
        require(address(feed) == expected.feed, "feed");
        (
            int256 strike,
            uint8 decimals,
            uint64 priceTime,
            StockSettlementLog.Side side,
            uint80 roundId,
            int256 answer,
            StockSettlementLog.Verdict verdict
        ) = abi.decode(
            entry.data, (int256, uint8, uint64, StockSettlementLog.Side, uint80, int256, StockSettlementLog.Verdict)
        );
        require(strike == expected.strike && priceTime == expected.priceTime && side == expected.side, "terms");
        require(roundId == expected.roundId && verdict == expected.verdict, "round and verdict");
        require(decimals == 8 && decimals == feed.decimals(), "the feed's 8 decimals");
        require(answer == expected.answer, "the answer Hyperodds' check read");
        (uint80 id, int256 read,, uint256 updatedAt,) = feed.getRoundData(roundId);
        require(id == roundId && read == answer, "the round's answer");
        require(updatedAt <= priceTime, "written before the price time");
        (,,, uint256 nextAt,) = feed.getRoundData(roundId + 1);
        require(nextAt > priceTime, "in effect at the price time");
        if (verdict == StockSettlementLog.Verdict.Agrees) {
            require((answer > strike) == (side == StockSettlementLog.Side.Yes), "Chainlink's side is the settled side");
        }
    }

    function testRecordsRealSettlementsAndReadsTheirRoundsBack() public {
        require(
            keccak256(bytes(FeedDescription(NVDA_FEED).description())) == keccak256("RHNVDA / USD")
                && keccak256(bytes(FeedDescription(SPCX_FEED).description())) == keccak256("Robinhood SPCX / USD"),
            "Chainlink's Robinhood Chain feeds"
        );
        Settled[4] memory all = [nvdaClosed(), nvdaTooClose(), nvdaAgrees(), spcxAgrees()];
        vm.recordLogs();
        for (uint256 i; i < all.length; ++i) {
            submit(all[i]);
        }
        LogForkVm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == all.length, "one event per record");
        for (uint256 i; i < all.length; ++i) {
            verify(logs[i], all[i]);
            require(log.recordedAt(all[i].outcome) == block.timestamp, "recorded");
        }
    }

    function testRefusesDuplicatesWrongRoundsAndContradictionsWithRealRounds() public {
        submit(nvdaAgrees());
        Settled memory again = nvdaAgrees();
        again.verdict = StockSettlementLog.Verdict.TooClose;
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(StockSettlementLog.AlreadyRecorded.selector, uint64(65_536)));
        log.record(
            again.outcome,
            again.symbol,
            again.strike,
            again.priceTime,
            again.side,
            again.feed,
            again.roundId,
            again.verdict
        );

        Settled memory s = spcxAgrees();
        s.roundId += 1;
        vm.prank(publisher);
        vm.expectRevert(StockSettlementLog.RoundNotInEffect.selector);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.verdict);
        s.roundId -= 2;
        vm.prank(publisher);
        vm.expectRevert(StockSettlementLog.RoundNotInEffect.selector);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.verdict);
        s.roundId = uint80(7 << 64) | 1;
        vm.prank(publisher);
        vm.expectRevert(StockSettlementLog.InvalidRound.selector);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.verdict);

        s = spcxAgrees();
        s.side = StockSettlementLog.Side.No;
        vm.prank(publisher);
        vm.expectRevert(StockSettlementLog.VerdictContradicted.selector);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.verdict);

        s = spcxAgrees();
        vm.expectRevert(StockSettlementLog.Unauthorized.selector);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.verdict);
        submit(s);
        require(log.recordedAt(65_540) == block.timestamp, "the right record goes through after the refusals");
    }
}
