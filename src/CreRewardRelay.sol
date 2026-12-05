// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {CcipMessage, ICcipRouter} from "./CcipMessage.sol";
import {RewardMessage} from "./RewardMessage.sol";

interface ICreReceiver {
    function onReport(bytes calldata metadata, bytes calldata report) external;
}

/// @notice Prototype transport for one reviewed CRE workflow; not a deployed reward settlement service.
/// @dev Trusts the fixed CRE forwarder's provider configuration and the CCIP router's default CCVs.
contract CreRewardRelay is ICreReceiver {
    struct Config {
        address forwarder;
        bytes32 workflowId;
        address router;
        uint64 destinationSelector;
        uint256 destinationChainId;
        address destinationVerifier;
        address vault;
        bytes32 policyHash;
        uint32 gasLimit;
    }

    address public immutable forwarder;
    bytes32 public immutable workflowId;
    ICcipRouter public immutable router;
    uint256 public immutable sourceChainId;
    uint64 public immutable destinationSelector;
    uint256 public immutable destinationChainId;
    address public immutable destinationVerifier;
    address public immutable vault;
    bytes32 public immutable policyHash;
    uint32 public immutable gasLimit;

    mapping(uint64 week => bytes32 statement) public statements;
    mapping(bytes32 statement => bytes report) public reports;
    uint256 private entered;

    error InvalidConfig();
    error UnauthorizedForwarder();
    error InvalidMetadata();
    error WrongWorkflow();
    error WrongChain();
    error ConflictingSettlement();
    error UnapprovedSettlement();
    error IncorrectFee(uint256 expected, uint256 received);
    error ReentrantCall();

    event Approved(uint64 indexed week, bytes32 indexed statement, bytes report);
    event Dispatched(bytes32 indexed statement, bytes32 indexed messageId, address indexed payer, uint256 fee);

    constructor(Config memory config) {
        if (
            config.forwarder.code.length == 0 || config.router.code.length == 0 || config.forwarder == config.router
                || config.workflowId == bytes32(0) || config.destinationSelector == 0 || config.destinationChainId == 0
                || config.destinationVerifier == address(0) || config.vault == address(0)
                || config.destinationVerifier == config.vault || config.policyHash == bytes32(0) || config.gasLimit == 0
        ) revert InvalidConfig();
        forwarder = config.forwarder;
        workflowId = config.workflowId;
        router = ICcipRouter(config.router);
        sourceChainId = block.chainid;
        destinationSelector = config.destinationSelector;
        destinationChainId = config.destinationChainId;
        destinationVerifier = config.destinationVerifier;
        vault = config.vault;
        policyHash = config.policyHash;
        gasLimit = config.gasLimit;
    }

    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 || interfaceId == type(ICreReceiver).interfaceId;
    }

    function onReport(bytes calldata metadata, bytes calldata report) external {
        if (msg.sender != forwarder) revert UnauthorizedForwarder();
        if (block.chainid != sourceChainId) revert WrongChain();
        // Production CRE metadata includes the two-byte report ID after the 62-byte workflow identity.
        if (metadata.length != 64) revert InvalidMetadata();
        if (bytes32(metadata[:32]) != workflowId) revert WrongWorkflow();
        (RewardMessage.Settlement memory settlement, bytes32 statement) =
            RewardMessage.decode(report, destinationChainId, vault, policyHash);
        bytes32 previous = statements[settlement.week];
        if (previous != bytes32(0)) {
            if (previous != statement) revert ConflictingSettlement();
            return;
        }
        statements[settlement.week] = statement;
        reports[statement] = report;
        emit Approved(settlement.week, statement, report);
    }

    function approved(bytes32 statement) external view returns (bool) {
        return reports[statement].length != 0;
    }

    function quote(bytes32 statement) external view returns (uint256) {
        if (block.chainid != sourceChainId) revert WrongChain();
        return router.getFee(destinationSelector, message(statement));
    }

    /// @notice The caller funds this message; no reward balance or previously sent ETH can pay the fee.
    function dispatch(bytes32 statement) external payable returns (bytes32 messageId) {
        if (entered != 0) revert ReentrantCall();
        if (block.chainid != sourceChainId) revert WrongChain();
        entered = 1;
        CcipMessage.Sent memory outbound = message(statement);
        uint256 fee = router.getFee(destinationSelector, outbound);
        if (msg.value != fee) revert IncorrectFee(fee, msg.value);
        messageId = router.ccipSend{value: msg.value}(destinationSelector, outbound);
        emit Dispatched(statement, messageId, msg.sender, fee);
        entered = 0;
    }

    function message(bytes32 statement) private view returns (CcipMessage.Sent memory) {
        bytes memory report = reports[statement];
        if (report.length == 0) revert UnapprovedSettlement();
        return CcipMessage.Sent({
            receiver: abi.encode(destinationVerifier),
            data: report,
            tokenAmounts: new CcipMessage.TokenAmount[](0),
            feeToken: address(0),
            // CCIP GenericExtraArgsV3: gas limit, full finality, default CCVs and executor, no token parameters.
            extraArgs: abi.encodePacked(bytes4(0xa69dd4aa), gasLimit, bytes4(0), bytes7(0))
        });
    }
}
