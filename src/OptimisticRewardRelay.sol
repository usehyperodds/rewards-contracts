// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {CcipMessage, ICcipRouter} from "./CcipMessage.sol";
import {RewardMessage} from "./RewardMessage.sol";

interface IRewardOracle {
    function getMinimumBond(address currency) external view returns (uint256);
    function assertTruth(
        bytes calldata claim,
        address asserter,
        address callbackRecipient,
        address escalationManager,
        uint64 liveness,
        address currency,
        uint256 bond,
        bytes32 identifier,
        bytes32 domainId
    ) external returns (bytes32);
    function settleAndGetAssertionResult(bytes32 assertionId) external returns (bool);
}

interface IRewardBond {
    function decimals() external view returns (uint8);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function approve(address spender, uint256 amount) external returns (bool);
}

interface IRewardInputLog {
    function policyHash() external view returns (bytes32);
    function chainId() external view returns (uint256);
    function rounds(uint64 week) external view returns (bytes32 cardHash, bytes32 head, uint64 count);
}

/// @notice Review candidate for bonded UMA assertions; requires public evidence and independent challengers.
/// @dev Production must pin Base OOv3 and WETH. UMA governance and CCIP configuration remain trusted dependencies.
contract OptimisticRewardRelay {
    struct Config {
        address oracle;
        address currency;
        address inputLog;
        address router;
        uint64 destinationSelector;
        uint256 destinationChainId;
        address destinationVerifier;
        address vault;
        bytes32 policyHash;
        bytes32 rulesHash;
        string rulesUri;
        uint64 liveness;
        uint256 minimumBond;
        uint32 gasLimit;
    }

    struct Proposal {
        bytes32 statement;
        uint64 week;
        bool finalized;
        bool accepted;
    }

    bytes32 public constant IDENTIFIER = bytes32("ASSERT_TRUTH2");
    IRewardOracle public immutable oracle;
    IRewardBond public immutable currency;
    IRewardInputLog public immutable inputLog;
    ICcipRouter public immutable router;
    uint256 public immutable sourceChainId;
    uint64 public immutable destinationSelector;
    uint256 public immutable destinationChainId;
    address public immutable destinationVerifier;
    address public immutable vault;
    bytes32 public immutable policyHash;
    bytes32 public immutable rulesHash;
    string public rulesUri;
    uint64 public immutable liveness;
    uint256 public immutable minimumBond;
    uint32 public immutable gasLimit;

    mapping(bytes32 assertionId => Proposal) public proposals;
    mapping(bytes32 assertionId => bytes report) public proposalReports;
    mapping(uint64 week => bytes32 statement) public statements;
    mapping(bytes32 statement => bytes report) public reports;
    uint256 private entered;

    error InvalidConfig();
    error InvalidUri();
    error InvalidEvidence();
    error MissingCard();
    error InvalidAssertion();
    error WrongChain();
    error BondTransferFailed();
    error UnapprovedSettlement();
    error IncorrectFee(uint256 expected, uint256 received);
    error ReentrantCall();

    event Proposed(
        bytes32 indexed assertionId,
        bytes32 indexed statement,
        address indexed asserter,
        uint256 bond,
        bytes32 evidenceHash,
        string evidenceUri
    );
    event Finalized(bytes32 indexed assertionId, bytes32 indexed statement, bool truthful, bool accepted);
    event Dispatched(bytes32 indexed statement, bytes32 indexed messageId, address indexed payer, uint256 fee);

    constructor(Config memory config) {
        if (
            config.oracle.code.length == 0 || config.currency.code.length == 0 || config.router.code.length == 0
                || config.inputLog.code.length == 0 || IRewardBond(config.currency).decimals() != 18
                || config.destinationSelector == 0 || config.destinationChainId == 0
                || config.destinationVerifier == address(0) || config.vault == address(0)
                || config.destinationVerifier == config.vault || config.policyHash == bytes32(0)
                || config.rulesHash == bytes32(0) || config.liveness < 1 days || config.gasLimit == 0
        ) revert InvalidConfig();
        if (
            IRewardInputLog(config.inputLog).policyHash() != config.policyHash
                || IRewardInputLog(config.inputLog).chainId() != block.chainid
        ) revert InvalidConfig();
        validateUri(config.rulesUri);
        oracle = IRewardOracle(config.oracle);
        currency = IRewardBond(config.currency);
        inputLog = IRewardInputLog(config.inputLog);
        router = ICcipRouter(config.router);
        sourceChainId = block.chainid;
        destinationSelector = config.destinationSelector;
        destinationChainId = config.destinationChainId;
        destinationVerifier = config.destinationVerifier;
        vault = config.vault;
        policyHash = config.policyHash;
        rulesHash = config.rulesHash;
        rulesUri = config.rulesUri;
        liveness = config.liveness;
        minimumBond = config.minimumBond;
        gasLimit = config.gasLimit;
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        if (block.chainid != sourceChainId) revert WrongChain();
        entered = 1;
        _;
        entered = 0;
    }

    function requiredBond(uint256 total) public view returns (uint256 bond) {
        bond = oracle.getMinimumBond(address(currency));
        if (bond < minimumBond) bond = minimumBond;
        if (bond < total) bond = total;
    }

    /// @notice evidenceHash is SHA-256 of the full archive; report.inputsHash commits its canonical normalized bundle.
    function claim(bytes calldata report, bytes32 evidenceHash, string calldata evidenceUri)
        public
        view
        returns (bytes memory)
    {
        if (block.chainid != sourceChainId) revert WrongChain();
        (RewardMessage.Settlement memory settlement,) =
            RewardMessage.decode(report, destinationChainId, vault, policyHash);
        if (evidenceHash == bytes32(0)) revert InvalidEvidence();
        validateUri(evidenceUri);
        bytes memory reportFields = abi.encodePacked(
            "report ABI=(uint256 chainId,address vault,bytes32 policyHash,uint64 week,bytes32 root,uint256 total,bytes32 inputsHash)\n",
            "report=0x",
            hexString(report),
            "\n"
        );
        bytes memory evidenceFields = abi.encodePacked(
            "evidence SHA-256=0x", hexString(abi.encodePacked(evidenceHash)), "\nevidence URI=", evidenceUri, "\n"
        );
        bytes memory rulesFields = abi.encodePacked(
            "rules SHA-256=0x", hexString(abi.encodePacked(rulesHash)), "\nrules URI=", rulesUri, "\n"
        );
        return abi.encodePacked(
            "Hyperodds payout-v3 settlement assertion, version 1.\n",
            "The report is the complete and correct allocation under the committed policy and dispute rules. ",
            "Evidence must be public, available, authentic, complete and independently verifiable, including ",
            "pre-deadline forecast acceptance and replacement ordering. Every receipt in the specified input log ",
            "and cutoff update must be revealed and verified, reproducing the exact record head and count; ",
            "none may be omitted. Eligibility uses the terms effective when each forecast was accepted. ",
            "Missing, unavailable, unverifiable, ",
            "incomplete or contradictory evidence makes this assertion false. Arithmetic over supplied values alone ",
            "is insufficient. The archive's canonical normalized bundle must have keccak256 equal to report.inputsHash. ",
            "SHA-256 of the full archive and dispute rules document must match the respective hashes below.\n",
            reportFields,
            evidenceFields,
            rulesFields,
            inputClaim(settlement.week)
        );
    }

    function propose(bytes calldata report, bytes32 evidenceHash, string calldata evidenceUri)
        external
        nonReentrant
        returns (bytes32 assertionId)
    {
        (RewardMessage.Settlement memory settlement, bytes32 statement) =
            RewardMessage.decode(report, destinationChainId, vault, policyHash);
        bytes memory assertionClaim = claim(report, evidenceHash, evidenceUri);
        uint256 bond = requiredBond(settlement.total);
        if (!currency.transferFrom(msg.sender, address(this), bond) || !currency.approve(address(oracle), bond)) {
            revert BondTransferFailed();
        }
        assertionId = oracle.assertTruth(
            assertionClaim,
            msg.sender,
            address(0),
            address(0),
            liveness,
            address(currency),
            bond,
            IDENTIFIER,
            bytes32(0)
        );
        if (!currency.approve(address(oracle), 0)) revert BondTransferFailed();
        if (assertionId == bytes32(0) || proposalReports[assertionId].length != 0) revert InvalidAssertion();
        proposals[assertionId] = Proposal(statement, settlement.week, false, false);
        proposalReports[assertionId] = report;
        emit Proposed(assertionId, statement, msg.sender, bond, evidenceHash, evidenceUri);
    }

    function finalize(bytes32 assertionId) external nonReentrant returns (bool accepted) {
        Proposal storage proposal = proposals[assertionId];
        if (proposalReports[assertionId].length == 0) revert InvalidAssertion();
        if (proposal.finalized) return proposal.accepted;
        bool truthful = oracle.settleAndGetAssertionResult(assertionId);
        bytes32 previous = statements[proposal.week];
        accepted = truthful && (previous == bytes32(0) || previous == proposal.statement);
        proposal.finalized = true;
        proposal.accepted = accepted;
        if (accepted && previous == bytes32(0)) {
            statements[proposal.week] = proposal.statement;
            reports[proposal.statement] = proposalReports[assertionId];
        }
        emit Finalized(assertionId, proposal.statement, truthful, accepted);
    }

    function approved(bytes32 statement) external view returns (bool) {
        return reports[statement].length != 0;
    }

    function quote(bytes32 statement) external view returns (uint256) {
        if (block.chainid != sourceChainId) revert WrongChain();
        return router.getFee(destinationSelector, message(statement));
    }

    function dispatch(bytes32 statement) external payable nonReentrant returns (bytes32 messageId) {
        CcipMessage.Sent memory outbound = message(statement);
        uint256 fee = router.getFee(destinationSelector, outbound);
        if (msg.value != fee) revert IncorrectFee(fee, msg.value);
        messageId = router.ccipSend{value: msg.value}(destinationSelector, outbound);
        emit Dispatched(statement, messageId, msg.sender, fee);
    }

    function message(bytes32 statement) private view returns (CcipMessage.Sent memory) {
        bytes memory report = reports[statement];
        if (report.length == 0) revert UnapprovedSettlement();
        return CcipMessage.Sent({
            receiver: abi.encode(destinationVerifier),
            data: report,
            tokenAmounts: new CcipMessage.TokenAmount[](0),
            feeToken: address(0),
            extraArgs: abi.encodePacked(bytes4(0xa69dd4aa), gasLimit, bytes4(0), bytes7(0))
        });
    }

    function hexString(bytes memory data) private pure returns (string memory) {
        bytes16 alphabet = "0123456789abcdef";
        bytes memory output = new bytes(data.length * 2);
        for (uint256 i; i < data.length; ++i) {
            output[2 * i] = alphabet[uint8(data[i]) >> 4];
            output[2 * i + 1] = alphabet[uint8(data[i]) & 15];
        }
        return string(output);
    }

    function inputClaim(uint64 week) private view returns (bytes memory) {
        (bytes32 cardHash, bytes32 head, uint64 count) = inputLog.rounds(week);
        if (cardHash == bytes32(0)) revert MissingCard();
        return abi.encodePacked(
            "input log chainId=0x",
            hexString(abi.encode(sourceChainId)),
            "\ninput log=0x",
            hexString(abi.encodePacked(address(inputLog))),
            "\ncard hash=0x",
            hexString(abi.encodePacked(cardHash)),
            "\nrecord head=0x",
            hexString(abi.encodePacked(head)),
            "\nrecord count uint64=0x",
            hexString(abi.encodePacked(count)),
            "\n"
        );
    }

    // Conservative public URI syntax excludes credentials, whitespace, fragments and claim delimiters.
    function validateUri(string memory uri) private pure {
        bytes memory value = bytes(uri);
        if (value.length > 512) revert InvalidUri();
        bytes32 prefix;
        assembly ("memory-safe") {
            prefix := mload(add(value, 32))
        }
        uint256 start;
        if (bytes8(prefix) == bytes8("https://")) start = 8;
        else if (bytes7(prefix) == bytes7("ipfs://")) start = 7;
        else revert InvalidUri();
        if (value.length <= start || !alphanumeric(uint8(value[start]))) revert InvalidUri();
        bool path;
        for (uint256 i = start; i < value.length; ++i) {
            uint8 c = uint8(value[i]);
            if (c == 47) path = true;
            if (alphanumeric(c) || c == 45 || c == 46) continue;
            if (path && (c == 47 || c == 95 || c == 126 || c == 63 || c == 38 || c == 61)) continue;
            revert InvalidUri();
        }
    }

    function alphanumeric(uint8 c) private pure returns (bool) {
        return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
    }
}
