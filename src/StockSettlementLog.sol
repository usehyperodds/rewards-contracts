// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

interface IChainlinkFeed {
    function decimals() external view returns (uint8);
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 roundId_, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice How each HIP-4 stock market settled against Chainlink's price on this chain, one record per market.
/// @dev Append-only, with no admin, no upgrade and no funds: a record cannot be changed or removed. Only
/// `publisher`, fixed at deployment, can write. Records live in `Recorded` events; storage keeps only when each
/// market was recorded, which is what refuses a second record.
///
/// The contract reads the named round from the feed, so a record's answer is the feed's, and checks that the round
/// was in effect at `priceTime`: written at or before it, with the next round in the same phase written after it.
/// The feed address is the publisher's to choose, so a reader still checks that it is Chainlink's proxy for the
/// stock.
///
/// Markets are "above" markets: Yes when the price at `priceTime` is above `strike`. The publisher's verdict also
/// allows for the gap between the feed and the price HIP-4 settles on, the feed's heartbeat and market hours, which
/// this contract does not know, so it only refuses a verdict that the answer and strike contradict.
contract StockSettlementLog {
    enum Side {
        Yes,
        No
    }

    enum Verdict {
        Agrees,
        OtherSide,
        TooClose,
        NotCheckable
    }

    address public immutable publisher;

    /// @notice When each HIP-4 outcome was recorded, in unix seconds; zero if it has not been.
    mapping(uint64 outcome => uint256) public recordedAt;

    /// @param symbol The stock's ticker, left-aligned: an uppercase letter, then uppercase letters, digits and dots,
    /// then zero bytes: bytes32("NVDA").
    /// @param strike In the feed's units: `decimals` places, as `answer`.
    /// @param side The side HIP-4 settled the market to.
    /// @param roundId The round in effect at `priceTime`; zero, with a zero answer, when the feed had none.
    event Recorded(
        uint64 indexed outcome,
        bytes32 indexed symbol,
        address indexed feed,
        int256 strike,
        uint8 decimals,
        uint64 priceTime,
        Side side,
        uint80 roundId,
        int256 answer,
        Verdict verdict
    );

    error InvalidPublisher();
    error Unauthorized();
    error AlreadyRecorded(uint64 outcome);
    error InvalidSymbol();
    error InvalidStrike();
    error InvalidPriceTime();
    error InvalidFeed();
    error InvalidRound();
    error RoundNotInEffect();
    error VerdictContradicted();

    constructor(address publisher_) {
        if (publisher_ == address(0)) revert InvalidPublisher();
        publisher = publisher_;
    }

    /// @notice Writes one market's check, once. Arguments are as in `Recorded`; the answer and decimals are read
    /// from `feed`.
    /// @param roundId The feed's round in effect at `priceTime`, or zero for a "not checkable" market whose feed
    /// had no round yet.
    function record(
        uint64 outcome,
        bytes32 symbol,
        int256 strike,
        uint64 priceTime,
        Side side,
        address feed,
        uint80 roundId,
        Verdict verdict
    ) external {
        if (msg.sender != publisher) revert Unauthorized();
        if (recordedAt[outcome] != 0) revert AlreadyRecorded(outcome);
        if (!isTicker(symbol)) revert InvalidSymbol();
        if (strike <= 0) revert InvalidStrike();
        if (priceTime == 0 || priceTime > block.timestamp) revert InvalidPriceTime();
        uint8 decimals = decimalsOf(feed);

        int256 answer;
        if (roundId != 0) answer = answerAt(feed, roundId, priceTime);
        else if (verdict != Verdict.NotCheckable) revert InvalidRound();
        if (verdict == Verdict.Agrees || verdict == Verdict.OtherSide) {
            bool sameSide = (answer > strike) == (side == Side.Yes);
            if (sameSide != (verdict == Verdict.Agrees)) revert VerdictContradicted();
        }

        recordedAt[outcome] = block.timestamp;
        emit Recorded(outcome, symbol, feed, strike, decimals, priceTime, side, roundId, answer, verdict);
    }

    /// @dev Calls are made low-level so that an address that is not a feed (no code, or answers that do not decode)
    /// fails with this contract's errors rather than an empty revert.
    function decimalsOf(address feed) private view returns (uint8) {
        (bool ok, bytes memory ret) = feed.staticcall(abi.encodeCall(IChainlinkFeed.decimals, ()));
        if (!ok || ret.length != 32) revert InvalidFeed();
        uint256 d = abi.decode(ret, (uint256));
        if (d > type(uint8).max) revert InvalidFeed();
        return uint8(d);
    }

    /// @dev A proxy numbers its rounds `phaseId << 64 | aggregatorRound`, phases from 1. For a phase's latest round
    /// the next id reads as zero or reverts, so the round counts as in effect. A later phase's first round before
    /// `priceTime` is not caught here.
    function answerAt(address feed, uint80 roundId, uint64 priceTime) private view returns (int256) {
        if (roundId >> 64 == 0) revert InvalidRound();
        (uint256 id, int256 answer, uint256 updatedAt) = roundOf(feed, roundId);
        if (id != roundId || answer <= 0 || updatedAt == 0) revert InvalidRound();
        if (updatedAt > priceTime) revert RoundNotInEffect();
        (,, uint256 nextAt) = roundOf(feed, roundId + 1);
        if (nextAt != 0 && nextAt <= priceTime) revert RoundNotInEffect();
        return answer;
    }

    /// @dev Zeros when the call fails or returns too little.
    function roundOf(address feed, uint80 roundId) private view returns (uint256 id, int256 answer, uint256 updatedAt) {
        (bool ok, bytes memory ret) = feed.staticcall(abi.encodeCall(IChainlinkFeed.getRoundData, (roundId)));
        if (!ok || ret.length < 160) return (0, 0, 0);
        (id, answer,, updatedAt,) = abi.decode(ret, (uint256, int256, uint256, uint256, uint256));
    }

    /// @dev An uppercase letter, then uppercase letters, digits and dots, then only zero bytes.
    function isTicker(bytes32 symbol) private pure returns (bool) {
        if (symbol[0] < "A" || symbol[0] > "Z") return false;
        for (uint256 i = 1; i < 32; ++i) {
            bytes1 c = symbol[i];
            if (c == 0) return uint256(symbol) << (8 * i) == 0;
            if (!((c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c == ".")) return false;
        }
        return true;
    }
}
