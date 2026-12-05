// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

interface IRewardSettlement {
    function policyHash() external view returns (bytes32);
    function verify(bytes32 statement, bytes calldata proof) external view returns (bool);
}

/// @notice Holds reward ETH and pays only allocations accepted by its fixed settlement verifier.
/// @dev The verifier must authenticate eligibility inputs as well as the allocation calculation.
/// A verifier accepting an operator's arbitrary payout root does not establish holder-only custody.
contract RewardsVault {
    struct Round {
        bytes32 root;
        bytes32 inputsHash;
        uint256 total;
        uint256 paid;
    }

    bytes32 public constant SETTLEMENT_TYPEHASH = keccak256(
        "RewardSettlement(uint256 chainId,address vault,bytes32 policyHash,uint64 week,bytes32 root,uint256 total,bytes32 inputsHash)"
    );

    IRewardSettlement public immutable verifier;
    bytes32 public immutable verifierCodeHash;
    bytes32 public immutable policyHash;
    uint64 public immutable firstWeek;

    uint64 public nextWeek;
    uint256 public totalAllocated;
    uint256 public totalPaid;
    mapping(uint64 week => Round) public rounds;
    mapping(uint64 week => mapping(address holder => bool)) public claimed;

    uint256 private entered;

    error InvalidVerifier();
    error InvalidPolicy();
    error InvalidWeek();
    error WeekNotEnded();
    error InvalidAllocation();
    error InvalidProof();
    error InsufficientFunds();
    error AlreadyClaimed();
    error TransferFailed();
    error ReentrantCall();

    event Funded(address indexed sender, uint256 amount);
    event Settled(uint64 indexed week, bytes32 root, uint256 total, bytes32 inputsHash);
    event Claimed(uint64 indexed week, address indexed holder, uint256 amount);

    constructor(address verifier_, bytes32 policyHash_, uint64 firstWeek_) {
        if (verifier_.code.length == 0) revert InvalidVerifier();
        if (policyHash_ == bytes32(0) || IRewardSettlement(verifier_).policyHash() != policyHash_) {
            revert InvalidPolicy();
        }
        if (firstWeek_ == 0 || (uint256(firstWeek_) + 3 days) % 7 days != 0) revert InvalidWeek();
        verifier = IRewardSettlement(verifier_);
        verifierCodeHash = verifier_.codehash;
        policyHash = policyHash_;
        firstWeek = firstWeek_;
        nextWeek = firstWeek_;
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    function reserved() public view returns (uint256) {
        return totalAllocated - totalPaid;
    }

    function available() public view returns (uint256) {
        return address(this).balance - reserved();
    }

    function statement(uint64 week, bytes32 root, uint256 total, bytes32 inputsHash) public view returns (bytes32) {
        return keccak256(
            abi.encode(SETTLEMENT_TYPEHASH, block.chainid, address(this), policyHash, week, root, total, inputsHash)
        );
    }

    function settle(uint64 week, bytes32 root, uint256 total, bytes32 inputsHash, bytes calldata proof)
        external
        nonReentrant
    {
        if (week != nextWeek) revert InvalidWeek();
        if (block.timestamp < uint256(week) + 7 days + 6 hours) revert WeekNotEnded();
        if (inputsHash == bytes32(0) || (total == 0) != (root == bytes32(0))) revert InvalidAllocation();
        if (total > available()) revert InsufficientFunds();
        if (address(verifier).codehash != verifierCodeHash) revert InvalidVerifier();
        if (!verifier.verify(statement(week, root, total, inputsHash), proof)) revert InvalidProof();

        rounds[week] = Round(root, inputsHash, total, 0);
        totalAllocated += total;
        nextWeek = week + uint64(7 days);
        emit Settled(week, root, total, inputsHash);
    }

    function leaf(uint64 week, address holder, uint256 amount) public view returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(block.chainid, address(this), week, holder, amount))));
    }

    /// @notice Anyone can relay a claim; its ETH always goes to the committed holder.
    function claim(uint64 week, address payable holder, uint256 amount, bytes32[] calldata proof)
        external
        nonReentrant
    {
        if (holder == address(0) || holder == address(this) || amount == 0) revert InvalidAllocation();
        if (claimed[week][holder]) revert AlreadyClaimed();
        Round storage round = rounds[week];
        if (round.root == bytes32(0)) revert InvalidProof();

        bytes32 hash = leaf(week, holder, amount);
        for (uint256 i; i < proof.length; ++i) {
            bytes32 sibling = proof[i];
            hash = hash < sibling
                ? keccak256(abi.encodePacked(hash, sibling))
                : keccak256(abi.encodePacked(sibling, hash));
        }
        if (hash != round.root) revert InvalidProof();
        if (amount > round.total - round.paid) revert InvalidAllocation();

        claimed[week][holder] = true;
        round.paid += amount;
        totalPaid += amount;
        (bool success,) = holder.call{value: amount}("");
        if (!success) revert TransferFailed();
        emit Claimed(week, holder, amount);
    }
}
