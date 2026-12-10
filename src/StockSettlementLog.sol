// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @notice How each HIP-4 stock market settled against Chainlink's price on this chain, one record per market.
/// @dev Append-only: a record cannot be changed or removed, and there is no admin, upgrade or funds. Only
/// `publisher`, fixed at deployment, can write. Records live in `Recorded` events; storage keeps only when each
/// market was recorded, which is what refuses a second record. Each record names the Chainlink feed and the round
/// read, so anyone can call `getRoundData(roundId)` on `feed` and compare the answer and its time.
///
/// Markets are "above" markets: Yes when the price at `priceTime` is above `strike`. The publisher's verdict also
/// allows for the feed's deviation band, its heartbeat and market hours, which this contract does not know, so it
/// only refuses a verdict that the record's own numbers contradict.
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

    /// @param symbol The underlying's ticker, ASCII and left-aligned: bytes32("NVDA").
    /// @param strike In the feed's units (`decimals()` places), like `answer`.
    /// @param side The side HIP-4 settled the market to.
    /// @param roundId The round in effect at `priceTime`; zero, with a zero answer, when the feed had none.
    event Recorded(
        uint64 indexed outcome,
        bytes32 indexed symbol,
        address indexed feed,
        int256 strike,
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
    error VerdictContradicted();

    constructor(address publisher_) {
        if (publisher_ == address(0)) revert InvalidPublisher();
        publisher = publisher_;
    }

    function record(
        uint64 outcome,
        bytes32 symbol,
        int256 strike,
        uint64 priceTime,
        Side side,
        address feed,
        uint80 roundId,
        int256 answer,
        Verdict verdict
    ) external {
        if (msg.sender != publisher) revert Unauthorized();
        if (recordedAt[outcome] != 0) revert AlreadyRecorded(outcome);
        if (symbol == bytes32(0)) revert InvalidSymbol();
        if (strike <= 0) revert InvalidStrike();
        if (priceTime == 0 || priceTime > block.timestamp) revert InvalidPriceTime();
        if (feed.code.length == 0) revert InvalidFeed();
        if (roundId == 0 ? answer != 0 || verdict != Verdict.NotCheckable : answer <= 0) revert InvalidRound();
        if (verdict == Verdict.Agrees || verdict == Verdict.OtherSide) {
            bool sameSide = (answer > strike) == (side == Side.Yes);
            if (sameSide != (verdict == Verdict.Agrees)) revert VerdictContradicted();
        }

        recordedAt[outcome] = block.timestamp;
        emit Recorded(outcome, symbol, feed, strike, priceTime, side, roundId, answer, verdict);
    }
}
