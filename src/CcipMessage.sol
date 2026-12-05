// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

// ABI subset of smartcontractkit/chainlink-ccip at 1e18ebe73a46623ce2f5a0b767a95a5f0a717bc7:
// chains/evm/contracts/{libraries/Client.sol,interfaces/IAny2EVMMessageReceiverV2.sol,interfaces/IRouterClient.sol}.
library CcipMessage {
    struct TokenAmount {
        address token;
        uint256 amount;
    }

    struct Received {
        bytes32 messageId;
        uint64 sourceChainSelector;
        bytes sender;
        bytes data;
        TokenAmount[] destTokenAmounts;
    }

    struct Sent {
        bytes receiver;
        bytes data;
        TokenAmount[] tokenAmounts;
        address feeToken;
        bytes extraArgs;
    }
}

interface ICcipRouter {
    function getFee(uint64 destinationChainSelector, CcipMessage.Sent calldata message) external view returns (uint256);
    function ccipSend(uint64 destinationChainSelector, CcipMessage.Sent calldata message)
        external
        payable
        returns (bytes32);
}

interface ICcipReceiver {
    function ccipReceive(CcipMessage.Received calldata message) external;
}

interface ICcipReceiverV2 is ICcipReceiver {
    function getCCVsAndFinalityConfig(uint64 sourceChainSelector, bytes calldata sender)
        external
        view
        returns (
            address[] memory requiredCCVs,
            address[] memory optionalCCVs,
            uint8 optionalThreshold,
            bytes4 allowedFinalityConfig
        );
}
