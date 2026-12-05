// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {IRewardSettlement} from "./RewardsVault.sol";

/// @notice Accepts a reward settlement certified by two of three fixed validators.
/// @dev Validators are trusted to authenticate inputs and apply the reward policy correctly.
contract QuorumRewardVerifier is IRewardSettlement {
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("Hyperodds reward settlement");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 private constant SETTLEMENT_TYPEHASH = keccak256("Settlement(bytes32 statement)");
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    bytes32 public immutable policyHash;
    address private immutable first;
    address private immutable second;
    address private immutable third;

    error InvalidValidators();
    error InvalidPolicy();

    constructor(address[3] memory validators, bytes32 policyHash_) {
        if (policyHash_ == bytes32(0)) revert InvalidPolicy();
        address previous;
        for (uint256 i; i < 3; ++i) {
            address validator = validators[i];
            if (validator <= previous || validator == address(this) || validator.code.length != 0) {
                revert InvalidValidators();
            }
            previous = validator;
        }
        first = validators[0];
        second = validators[1];
        third = validators[2];
        policyHash = policyHash_;
    }

    function getValidators() external view returns (address[3] memory) {
        return [first, second, third];
    }

    function threshold() external pure returns (uint256) {
        return 2;
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    function attestationDigest(bytes32 statement) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked("\x19\x01", domainSeparator(), keccak256(abi.encode(SETTLEMENT_TYPEHASH, statement)))
        );
    }

    /// @param proof ABI-encoded bytes[] of 2 or 3 signatures, sorted by recovered signer address.
    function verify(bytes32 statement, bytes calldata proof) external view returns (bool) {
        bytes[] memory signatures = abi.decode(proof, (bytes[]));
        if (signatures.length < 2 || signatures.length > 3) return false;
        bytes32 digest = attestationDigest(statement);
        address previous;
        for (uint256 i; i < signatures.length; ++i) {
            address signer = _recover(digest, signatures[i]);
            if (signer <= previous || (signer != first && signer != second && signer != third)) return false;
            previous = signer;
        }
        return true;
    }

    function _recover(bytes32 digest, bytes memory signature) private pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly ("memory-safe") {
            r := mload(add(signature, 0x20))
            s := mload(add(signature, 0x40))
            v := byte(0, mload(add(signature, 0x60)))
        }
        if (uint256(s) > HALF_ORDER || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
