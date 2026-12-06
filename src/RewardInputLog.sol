// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

/// @notice Timestamped acceptance evidence, not a settlement authority.
/// @dev The publisher can censor or halt publication. Every receipt must be revealed for settlement;
/// an unavailable or invalid receipt must block the week rather than be silently omitted.
contract RewardInputLog {
    bytes32 public constant RECEIPT_TYPEHASH = keccak256(
        "RewardReceipt(uint256 chainId,address inputLog,bytes32 policyHash,bytes32 signedBatchDigest,bytes32 signatureHash,bytes32 salt)"
    );

    struct Week {
        bytes32 cardHash;
        bytes32 head;
        uint64 count;
    }

    address public immutable publisher;
    bytes32 public immutable policyHash;
    uint64 public immutable firstWeek;
    uint256 public immutable chainId;
    mapping(uint64 week => Week) public rounds;
    mapping(uint64 week => mapping(bytes32 commitment => bool)) public recorded;

    error InvalidConfig();
    error Unauthorized();
    error WrongChain();
    error OutsideWeek();
    error InvalidHash();
    error CardAlreadyPublished();
    error CardNotPublished();
    error DuplicateReceipt();
    error OutsideAcceptanceWindow();

    event CardPublished(uint64 indexed week, bytes32 indexed cardHash);
    event Accepted(uint64 indexed week, uint64 indexed sequence, bytes32 indexed commitment, bytes32 head);
    event CutoffsUpdated(uint64 indexed week, uint64 indexed sequence, bytes32 indexed commitment, bytes32 head);

    constructor(address publisher_, bytes32 policyHash_, uint64 firstWeek_) {
        if (
            publisher_ == address(0) || policyHash_ == bytes32(0) || firstWeek_ == 0
                || (uint256(firstWeek_) + 3 days) % 7 days != 0
        ) revert InvalidConfig();
        publisher = publisher_;
        policyHash = policyHash_;
        firstWeek = firstWeek_;
        chainId = block.chainid;
    }

    modifier duringWeek(uint64 week) {
        if (msg.sender != publisher) revert Unauthorized();
        if (block.chainid != chainId) revert WrongChain();
        if (
            week < firstWeek || (uint256(week) + 3 days) % 7 days != 0 || block.timestamp < week
                || block.timestamp >= uint256(week) + 7 days
        ) revert OutsideWeek();
        _;
    }

    function publishCard(uint64 week, bytes32 cardHash, uint64 validAfter, uint64 validUntil)
        external
        duringWeek(week)
    {
        if (block.timestamp < validAfter || block.timestamp >= validUntil) {
            revert OutsideAcceptanceWindow();
        }
        if (cardHash == bytes32(0)) revert InvalidHash();
        if (rounds[week].cardHash != bytes32(0)) revert CardAlreadyPublished();
        rounds[week].cardHash = cardHash;
        emit CardPublished(week, cardHash);
    }

    /// @dev Per-market deadlines and signed-batch validity must be checked from the revealed evidence.
    function accept(uint64 week, bytes32 commitment, uint64 validAfter, uint64 validUntil)
        external
        duringWeek(week)
        returns (uint64 sequence)
    {
        if (block.timestamp < validAfter || block.timestamp >= validUntil) {
            revert OutsideAcceptanceWindow();
        }
        sequence = append(week, 0, commitment);
        emit Accepted(week, sequence, commitment, rounds[week].head);
    }

    /// @dev Preserve the effective cutoff history; later changes cannot invalidate earlier accepted forecasts.
    function updateCutoffs(uint64 week, bytes32 commitment, uint64 validAfter)
        external
        duringWeek(week)
        returns (uint64 sequence)
    {
        if (block.timestamp < validAfter) revert OutsideAcceptanceWindow();
        sequence = append(week, 1, commitment);
        emit CutoffsUpdated(week, sequence, commitment, rounds[week].head);
    }

    function append(uint64 week, uint8 kind, bytes32 commitment) private returns (uint64 sequence) {
        Week storage state = rounds[week];
        if (state.cardHash == bytes32(0)) revert CardNotPublished();
        if (commitment == bytes32(0)) revert InvalidHash();
        if (recorded[week][commitment]) revert DuplicateReceipt();
        recorded[week][commitment] = true;
        sequence = ++state.count;
        state.head = keccak256(abi.encode(state.head, sequence, kind, commitment, block.timestamp));
    }

    function receiptHash(bytes32 signedBatchDigest, bytes calldata signature, bytes32 salt)
        external
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(
                RECEIPT_TYPEHASH, chainId, address(this), policyHash, signedBatchDigest, keccak256(signature), salt
            )
        );
    }
}
