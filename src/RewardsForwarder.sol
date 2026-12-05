// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

interface IRewardsSafe {
    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool success);
}

/// @notice Anyone can forward the Safe's ETH, but only to the immutable rewards vault.
contract RewardsForwarder {
    address public immutable safe;
    address public immutable vault;
    bool private forwarding;

    event Forwarded(uint256 amount);

    error InvalidConfiguration();
    error ForwardFailed();
    error ReentrantCall();

    constructor(address safe_, address vault_) {
        if (
            safe_ == vault_ || safe_ == address(this) || vault_ == address(this) || safe_.code.length == 0
                || vault_.code.length == 0
        ) revert InvalidConfiguration();
        safe = safe_;
        vault = vault_;
    }

    function forward() external returns (uint256 amount) {
        if (forwarding) revert ReentrantCall();
        amount = safe.balance;
        if (amount == 0) return 0;

        forwarding = true;
        if (!IRewardsSafe(safe).execTransactionFromModule(vault, amount, "", 0)) revert ForwardFailed();
        forwarding = false;
        emit Forwarded(amount);
    }
}
