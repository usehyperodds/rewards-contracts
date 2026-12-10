// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {StockSettlementLog} from "../src/StockSettlementLog.sol";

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

interface ChainlinkFeed {
    function decimals() external view returns (uint8);
    function description() external view returns (string memory);
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 roundId_, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// Records two HIP-4 stock markets that settled on 10 Dec 2026 on a Robinhood Chain fork, then reads each record's
/// Chainlink round back from the live feed, as anyone checking the log would.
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
        int256 answer;
        StockSettlementLog.Verdict verdict;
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

    /// Outcome's "NVDA above 132.76 at Dec 10 21:00 UTC", settled No.
    function nvda() private pure returns (Settled memory) {
        return Settled(
            65_536,
            bytes32("NVDA"),
            132_76000000,
            1_796_936_400,
            StockSettlementLog.Side.No,
            NVDA_FEED,
            18_446_744_073_709_554_757,
            125_69109766,
            StockSettlementLog.Verdict.Agrees
        );
    }

    /// Outcome's "SPCX above 137.95 at Dec 10 21:00 UTC", settled Yes.
    function spcx() private pure returns (Settled memory) {
        return Settled(
            65_540,
            bytes32("SPCX"),
            137_95000000,
            1_796_936_400,
            StockSettlementLog.Side.Yes,
            SPCX_FEED,
            18_446_744_073_709_557_081,
            139_39420000,
            StockSettlementLog.Verdict.Agrees
        );
    }

    function submit(Settled memory s) private {
        vm.prank(publisher);
        log.record(s.outcome, s.symbol, s.strike, s.priceTime, s.side, s.feed, s.roundId, s.answer, s.verdict);
    }

    /// What a reader does with a record: read the round on its feed, check the answer, and check that the round was
    /// the one in effect at the price time.
    function verify(LogForkVm.Log memory entry) private view returns (uint64 outcome) {
        require(entry.emitter == address(log) && entry.topics.length == 4, "a Recorded event");
        outcome = uint64(uint256(entry.topics[1]));
        address feed = address(uint160(uint256(entry.topics[3])));
        (
            int256 strike,
            uint64 priceTime,
            StockSettlementLog.Side side,
            uint80 roundId,
            int256 answer,
            StockSettlementLog.Verdict verdict
        ) = abi.decode(
            entry.data, (int256, uint64, StockSettlementLog.Side, uint80, int256, StockSettlementLog.Verdict)
        );
        ChainlinkFeed source = ChainlinkFeed(feed);
        require(source.decimals() == 8, "strike and answer in the feed's 8 decimals");
        (uint80 id, int256 read,, uint256 updatedAt,) = source.getRoundData(roundId);
        require(id == roundId && read == answer, "recorded answer is the round's");
        require(updatedAt <= priceTime, "round written before the price time");
        (,,, uint256 nextAt,) = source.getRoundData(roundId + 1);
        require(nextAt > priceTime, "round in effect at the price time");
        bool saysYes = answer > strike;
        require(verdict == StockSettlementLog.Verdict.Agrees, "both agree");
        require(saysYes == (side == StockSettlementLog.Side.Yes), "Chainlink's side is the settled side");
    }

    function testRecordsRealSettlementsAndReadsTheirRoundsBack() public {
        require(
            keccak256(bytes(ChainlinkFeed(NVDA_FEED).description())) == keccak256("RHNVDA / USD")
                && keccak256(bytes(ChainlinkFeed(SPCX_FEED).description())) == keccak256("Robinhood SPCX / USD"),
            "Chainlink's Robinhood Chain feeds"
        );
        vm.recordLogs();
        submit(nvda());
        submit(spcx());
        LogForkVm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 2, "two records");
        require(verify(logs[0]) == 65_536 && verify(logs[1]) == 65_540, "in order");
        require(logs[0].topics[2] == bytes32("NVDA") && logs[1].topics[2] == bytes32("SPCX"), "symbols");
        require(log.recordedAt(65_536) == block.timestamp && log.recordedAt(65_540) == block.timestamp, "recorded");
    }

    function testRefusesDuplicatesAndContradictionsWithRealRounds() public {
        submit(nvda());
        vm.prank(publisher);
        vm.expectRevert(abi.encodeWithSelector(StockSettlementLog.AlreadyRecorded.selector, uint64(65_536)));
        log.record(
            65_536,
            bytes32("NVDA"),
            132_76000000,
            1_796_936_400,
            StockSettlementLog.Side.No,
            NVDA_FEED,
            18_446_744_073_709_554_757,
            125_69109766,
            StockSettlementLog.Verdict.TooClose
        );

        Settled memory wrong = spcx();
        wrong.side = StockSettlementLog.Side.No;
        vm.prank(publisher);
        vm.expectRevert(StockSettlementLog.VerdictContradicted.selector);
        log.record(
            wrong.outcome,
            wrong.symbol,
            wrong.strike,
            wrong.priceTime,
            wrong.side,
            wrong.feed,
            wrong.roundId,
            wrong.answer,
            wrong.verdict
        );

        Settled memory stranger = spcx();
        vm.expectRevert(StockSettlementLog.Unauthorized.selector);
        log.record(
            stranger.outcome,
            stranger.symbol,
            stranger.strike,
            stranger.priceTime,
            stranger.side,
            stranger.feed,
            stranger.roundId,
            stranger.answer,
            stranger.verdict
        );
        require(log.recordedAt(65_540) == 0, "refusals recorded nothing");
    }
}
