// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {CcipMessage, ICcipReceiver, ICcipReceiverV2} from "./CcipMessage.sol";
import {RewardMessage} from "./RewardMessage.sol";
import {IRewardSettlement} from "./RewardsVault.sol";

/// @notice Prototype verifier for finalized messages from one fixed CRE relay.
/// @dev Provider configuration and the reviewed workflow remain trusted to compute eligible allocations.
contract CcipRewardVerifier is IRewardSettlement, ICcipReceiverV2 {
    address public immutable router;
    uint64 public immutable sourceSelector;
    address public immutable sourceRelay;
    uint256 public immutable destinationChainId;
    address public immutable vault;
    bytes32 public immutable policyHash;

    mapping(bytes32 statement => bool) public approved;
    mapping(uint64 week => bytes32 statement) public statements;

    error InvalidConfig();
    error UnauthorizedRouter();
    error WrongSource();
    error UnexpectedTokens();
    error WrongChain();
    error ConflictingSettlement();

    event Approved(bytes32 indexed messageId, uint64 indexed week, bytes32 indexed statement);

    constructor(address router_, uint64 sourceSelector_, address sourceRelay_, address vault_, bytes32 policyHash_) {
        if (
            router_.code.length == 0 || sourceSelector_ == 0 || sourceRelay_ == address(0) || vault_ == address(0)
                || vault_ == address(this) || policyHash_ == bytes32(0)
        ) revert InvalidConfig();
        router = router_;
        sourceSelector = sourceSelector_;
        sourceRelay = sourceRelay_;
        destinationChainId = block.chainid;
        vault = vault_;
        policyHash = policyHash_;
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 || interfaceId == type(ICcipReceiver).interfaceId
            || interfaceId == type(ICcipReceiverV2).interfaceId;
    }

    // Empty CCV lists select the provider's default CCV; zero finality permits only fully finalized messages.
    function getCCVsAndFinalityConfig(uint64, bytes calldata)
        external
        pure
        returns (address[] memory, address[] memory, uint8, bytes4)
    {
        return (new address[](0), new address[](0), 0, bytes4(0));
    }

    function ccipReceive(CcipMessage.Received calldata message) external {
        if (msg.sender != router) revert UnauthorizedRouter();
        if (block.chainid != destinationChainId) revert WrongChain();
        if (
            message.sourceChainSelector != sourceSelector || message.sender.length != 32
                || abi.decode(message.sender, (address)) != sourceRelay
        ) revert WrongSource();
        if (message.destTokenAmounts.length != 0) revert UnexpectedTokens();
        (RewardMessage.Settlement memory settlement, bytes32 statement) =
            RewardMessage.decode(message.data, destinationChainId, vault, policyHash);
        bytes32 previous = statements[settlement.week];
        if (previous != bytes32(0) && previous != statement) revert ConflictingSettlement();
        statements[settlement.week] = statement;
        approved[statement] = true;
        emit Approved(message.messageId, settlement.week, statement);
    }

    function verify(bytes32 statement, bytes calldata proof) external view returns (bool) {
        return block.chainid == destinationChainId && proof.length == 0 && approved[statement];
    }
}
