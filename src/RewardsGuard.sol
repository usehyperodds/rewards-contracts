// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @notice Permanently disables owner transactions. Funds move only through the separately verified forwarding module.
contract RewardsGuard {
    error OwnerTransactionsDisabled();

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 || interfaceId == 0xe6d7a83a;
    }

    function checkTransaction(
        address,
        uint256,
        bytes memory,
        uint8,
        uint256,
        uint256,
        uint256,
        address,
        address payable,
        bytes memory,
        address
    ) public pure {
        revert OwnerTransactionsDisabled();
    }

    function checkAfterExecution(bytes32, bool) external pure {
        revert OwnerTransactionsDisabled();
    }
}
