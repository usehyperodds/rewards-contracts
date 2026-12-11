// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

interface ChainlinkFeed {
    function decimals() external view returns (uint8);
    function getRoundData(uint80 roundId)
        external
        view
        returns (uint80 roundId_, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound);
}

/// @notice How each HIP-4 stock market settled against Chainlink's price on this chain, one record per market.
/// @dev Append-only: a record cannot be changed or removed, and there is no admin, upgrade or funds. Only
/// `publisher`, fixed at deployment, can write. Records live in `Recorded` events; storage keeps only when each
/// market was recorded, which is what refuses a second record.
///
/// The contract reads the named round from the feed itself: the answer in a record is the feed's, and the round
/// was the one in effect at the price time as far as the feed's current phase shows (the next round in the same
/// phase came after it). The feed address is the publisher's to choose, so a reader still checks that it is
/// Chainlink's proxy for the stock.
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

    /// @param symbol The stock's ticker, ASCII and left-aligned: bytes32("NVDA").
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
        if (feed.code.length == 0) revert InvalidFeed();
        uint8 decimals;
        try ChainlinkFeed(feed).decimals() returns (uint8 d) {
            decimals = d;
        } catch {
            revert InvalidFeed();
        }

        int256 answer;
        if (roundId != 0) answer = answerAt(ChainlinkFeed(feed), roundId, priceTime);
        else if (verdict != Verdict.NotCheckable) revert InvalidRound();
        if (verdict == Verdict.Agrees || verdict == Verdict.OtherSide) {
            bool sameSide = (answer > strike) == (side == Side.Yes);
            if (sameSide != (verdict == Verdict.Agrees)) revert VerdictContradicted();
        }

        recordedAt[outcome] = block.timestamp;
        emit Recorded(outcome, symbol, feed, strike, decimals, priceTime, side, roundId, answer, verdict);
    }

    /// @dev Past a phase's last round the proxy returns zeros or reverts for the next id, which leaves the round in
    /// effect; a round followed by a later phase's first round before `priceTime` is not caught here.
    function answerAt(ChainlinkFeed feed, uint80 roundId, uint64 priceTime) private view returns (int256 answer) {
        uint80 id;
        uint256 updatedAt;
        try feed.getRoundData(roundId) returns (uint80 id_, int256 answer_, uint256, uint256 updatedAt_, uint80) {
            (id, answer, updatedAt) = (id_, answer_, updatedAt_);
        } catch {
            revert InvalidRound();
        }
        if (id != roundId || answer <= 0 || updatedAt == 0) revert InvalidRound();
        if (updatedAt > priceTime) revert RoundNotInEffect();
        try feed.getRoundData(roundId + 1) returns (uint80, int256, uint256, uint256 nextAt, uint80) {
            if (nextAt != 0 && nextAt <= priceTime) revert RoundNotInEffect();
        } catch {}
    }

    /// @dev Uppercase letters, digits and dots from the first byte, then only zero bytes.
    function isTicker(bytes32 symbol) private pure returns (bool) {
        for (uint256 i; i < 32; ++i) {
            bytes1 c = symbol[i];
            if (c == 0) return i > 0 && uint256(symbol) << (8 * i) == 0;
            if (!((c >= "A" && c <= "Z") || (c >= "0" && c <= "9") || c == ".")) return false;
        }
        return true;
    }
}
