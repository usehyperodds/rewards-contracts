// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

library RewardMessage {
    bytes32 internal constant TYPEHASH = keccak256(
        "RewardSettlement(uint256 chainId,address vault,bytes32 policyHash,uint64 week,bytes32 root,uint256 total,bytes32 inputsHash)"
    );

    struct Settlement {
        uint256 chainId;
        address vault;
        bytes32 policyHash;
        uint64 week;
        bytes32 root;
        uint256 total;
        bytes32 inputsHash;
    }

    error InvalidReport();
    error WrongDomain();
    error WeekNotEnded();

    function decode(bytes calldata data, uint256 chainId, address vault, bytes32 policyHash)
        internal
        view
        returns (Settlement memory settlement, bytes32 statement)
    {
        if (data.length != 224) revert InvalidReport();
        settlement = abi.decode(data, (Settlement));
        if (settlement.chainId != chainId || settlement.vault != vault || settlement.policyHash != policyHash) {
            revert WrongDomain();
        }
        if (
            settlement.week == 0 || (uint256(settlement.week) + 3 days) % 7 days != 0
                || settlement.inputsHash == bytes32(0) || (settlement.total == 0) != (settlement.root == bytes32(0))
        ) revert InvalidReport();
        if (block.timestamp < uint256(settlement.week) + 7 days + 6 hours) revert WeekNotEnded();
        statement = keccak256(abi.encode(TYPEHASH, settlement));
    }
}
