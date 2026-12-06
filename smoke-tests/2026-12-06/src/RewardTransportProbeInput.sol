// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @notice Synthetic, empty input fixture for an unfunded UMA/CCIP transport probe.
/// @dev This is not a forecast log and makes no claim of historical card publication.
contract RewardTransportProbeInput {
    bytes32 public immutable policyHash;
    uint256 public immutable chainId;
    uint64 public immutable week;
    bytes32 public immutable cardHash;
    uint256 public immutable createdAt;

    error InvalidFixture();

    constructor(bytes32 policyHash_, uint64 week_, bytes32 cardHash_) {
        if (
            policyHash_ == bytes32(0) || cardHash_ == bytes32(0) || week_ == 0
                || (uint256(week_) + 3 days) % 7 days != 0
                || block.timestamp < uint256(week_) + 7 days + 6 hours
        ) revert InvalidFixture();
        policyHash = policyHash_;
        chainId = block.chainid;
        week = week_;
        cardHash = cardHash_;
        createdAt = block.timestamp;
    }

    function rounds(uint64 week_) external view returns (bytes32, bytes32, uint64) {
        return (week_ == week ? cardHash : bytes32(0), bytes32(0), 0);
    }
}
