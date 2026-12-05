// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {QuorumRewardVerifier} from "../src/QuorumRewardVerifier.sol";
import {RewardsVault} from "../src/RewardsVault.sol";

interface QuorumVm {
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function deal(address account, uint256 balance) external;
    function warp(uint256 timestamp) external;
    function chainId(uint256 chainId_) external;
    function etch(address account, bytes calldata code) external;
    function expectRevert() external;
    function expectRevert(bytes4 selector) external;
    function getNonce(address account) external view returns (uint64);
    function computeCreateAddress(address deployer, uint256 nonce) external pure returns (address);
}

contract QuorumRewardVerifierTest {
    QuorumVm private constant vm = QuorumVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant CURVE_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
    bytes32 private constant POLICY = keccak256("quorum-test-policy");
    bytes32 private constant STATEMENT = keccak256("quorum-test-settlement");
    bytes32 private constant INPUTS = keccak256("quorum-test-inputs");
    uint64 private constant WEEK = 4 days;
    address payable private constant HOLDER = payable(address(0xBEEF));

    uint256[3] private keys;
    address[3] private validators;
    QuorumRewardVerifier private verifier;

    function setUp() public {
        keys = [uint256(0xA11CE), uint256(0xB0B), uint256(0xCAFE)];
        for (uint256 i; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                if (vm.addr(keys[j]) < vm.addr(keys[i])) (keys[i], keys[j]) = (keys[j], keys[i]);
            }
            validators[i] = vm.addr(keys[i]);
        }
        verifier = new QuorumRewardVerifier(validators, POLICY);
    }

    function testConfigurationIsPublicAndFixed() public view {
        address[3] memory actual = verifier.getValidators();
        require(verifier.threshold() == 2 && verifier.policyHash() == POLICY, "policy");
        for (uint256 i; i < 3; ++i) {
            require(actual[i] == validators[i], "validators");
        }
    }

    function testConstructorRejectsZeroPolicy() public {
        vm.expectRevert(QuorumRewardVerifier.InvalidPolicy.selector);
        new QuorumRewardVerifier(validators, bytes32(0));
    }

    function testConstructorRejectsZeroOrDuplicateValidators() public {
        address[3] memory invalid = validators;
        invalid[0] = address(0);
        vm.expectRevert(QuorumRewardVerifier.InvalidValidators.selector);
        new QuorumRewardVerifier(invalid, POLICY);
        invalid = validators;
        invalid[1] = invalid[0];
        vm.expectRevert(QuorumRewardVerifier.InvalidValidators.selector);
        new QuorumRewardVerifier(invalid, POLICY);
    }

    function testConstructorRejectsUnsortedValidators() public {
        address[3] memory invalid = validators;
        (invalid[0], invalid[1]) = (invalid[1], invalid[0]);
        vm.expectRevert(QuorumRewardVerifier.InvalidValidators.selector);
        new QuorumRewardVerifier(invalid, POLICY);
    }

    function testConstructorRejectsContractValidator() public {
        address[3] memory invalid = _withValidator(address(this));
        vm.expectRevert(QuorumRewardVerifier.InvalidValidators.selector);
        new QuorumRewardVerifier(invalid, POLICY);
    }

    function testConstructorRejectsItselfAsValidator() public {
        address predicted = vm.computeCreateAddress(address(this), vm.getNonce(address(this)));
        address[3] memory invalid = _withValidator(predicted);
        vm.expectRevert(QuorumRewardVerifier.InvalidValidators.selector);
        new QuorumRewardVerifier(invalid, POLICY);
    }

    function testDigestMatchesClientVector() public {
        address target = 0x1111111111111111111111111111111111111111;
        vm.etch(target, address(verifier).code);
        vm.chainId(4663);
        QuorumRewardVerifier copy = QuorumRewardVerifier(target);
        // Generated independently with viem's hashDomain and hashTypedData.
        require(copy.domainSeparator() == 0xd57ce45af8b92075b5ebe12c9b8d3bb03c8f975ec5f9e4eb1f53a50ceec32fad, "domain");
        require(
            copy.attestationDigest(bytes32(uint256(1)))
                == 0x92cf1b1f9b2aecce08e8d889f566096367e68f179602671613a1329ca6a79461,
            "digest"
        );
    }

    function testFuzzAnyTwoDistinctValidatorsCanCertify(bytes32 statement, uint8 a, uint8 b) public {
        uint256 first = uint256(a) % 3;
        uint256 second = uint256(b) % 3;
        if (first == second) second = (second + 1) % 3;
        if (second < first) (first, second) = (second, first);
        bytes32 digest = verifier.attestationDigest(statement);
        bytes[] memory signatures = new bytes[](2);
        signatures[0] = _sign(keys[first], digest);
        signatures[1] = _sign(keys[second], digest);
        require(verifier.verify(statement, abi.encode(signatures)), "two validators");
    }

    function testAllThreeValidatorsCanCertify() public {
        require(verifier.verify(STATEMENT, abi.encode(_signatures(STATEMENT, 3))), "three validators");
    }

    function testOneValidatorCannotCertify() public {
        require(!verifier.verify(STATEMENT, abi.encode(_signatures(STATEMENT, 1))), "single validator");
        require(!verifier.verify(STATEMENT, abi.encode(new bytes[](0))), "empty quorum");
    }

    function testTooManySignaturesAreRejected() public view {
        bytes[] memory signatures = new bytes[](4);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "four signatures");
    }

    function testDuplicateValidatorCannotMeetThreshold() public {
        bytes[] memory signatures = _signatures(STATEMENT, 2);
        signatures[1] = signatures[0];
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "duplicate");
    }

    function testUnsortedSignaturesAreRejected() public {
        bytes[] memory signatures = _signatures(STATEMENT, 2);
        (signatures[0], signatures[1]) = (signatures[1], signatures[0]);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "unsorted");
    }

    function testUnauthorizedSignerCannotMeetThreshold() public {
        uint256 outsiderKey = 0xBAD;
        bytes32 digest = verifier.attestationDigest(STATEMENT);
        bytes[] memory signatures = new bytes[](2);
        signatures[0] = _sign(keys[0], digest);
        signatures[1] = _sign(outsiderKey, digest);
        if (vm.addr(outsiderKey) < validators[0]) (signatures[0], signatures[1]) = (signatures[1], signatures[0]);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "outsider");
    }

    function testRejectsWrongSignatureLengths() public {
        bytes[] memory signatures = _signatures(STATEMENT, 2);
        signatures[1] = new bytes(0);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "empty");
        signatures[1] = new bytes(64);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "compact");
        signatures[1] = new bytes(66);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "long");
    }

    function testRejectsNonCanonicalV() public {
        bytes[] memory signatures = _signatures(STATEMENT, 2);
        signatures[1][64] = bytes1(uint8(signatures[1][64]) - 27);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "zero-one v");
        signatures[1][64] = bytes1(uint8(29));
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "invalid v");
    }

    function testRejectsMalleableHighS() public {
        bytes32 digest = verifier.attestationDigest(STATEMENT);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(keys[1], digest);
        bytes32 highS = bytes32(CURVE_ORDER - uint256(s));
        uint8 otherV = v == 27 ? 28 : 27;
        require(ecrecover(digest, otherV, r, highS) == validators[1], "same signer");
        bytes[] memory signatures = _signatures(STATEMENT, 2);
        signatures[1] = abi.encodePacked(r, highS, otherV);
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "high s");
    }

    function testRejectsZeroRecovery() public {
        bytes[] memory signatures = _signatures(STATEMENT, 2);
        signatures[1] = abi.encodePacked(bytes32(0), bytes32(0), uint8(27));
        require(!verifier.verify(STATEMENT, abi.encode(signatures)), "zero recovery");
    }

    function testMalformedAbiProofReverts() public {
        vm.expectRevert();
        verifier.verify(STATEMENT, hex"00");
    }

    function testSignaturesCannotReplayDifferentStatement() public {
        bytes memory proof = abi.encode(_signatures(STATEMENT, 2));
        require(!verifier.verify(keccak256("different settlement"), proof), "statement replay");
    }

    function testSignaturesCannotReplayDifferentVerifier() public {
        QuorumRewardVerifier other = new QuorumRewardVerifier(validators, POLICY);
        bytes memory proof = abi.encode(_signatures(STATEMENT, 2));
        require(!other.verify(STATEMENT, proof), "verifier replay");
    }

    function testSignaturesCannotReplayDifferentChain() public {
        bytes memory proof = abi.encode(_signatures(STATEMENT, 2));
        bytes32 domain = verifier.domainSeparator();
        vm.chainId(block.chainid + 1);
        require(verifier.domainSeparator() != domain, "chain domain");
        require(!verifier.verify(STATEMENT, proof), "chain replay");
    }

    function testSignaturesCannotReplayDifferentVaultOrPolicy() public {
        RewardsVault vault = new RewardsVault(address(verifier), POLICY, WEEK);
        RewardsVault other = new RewardsVault(address(verifier), POLICY, WEEK);
        bytes32 root = vault.leaf(WEEK, HOLDER, 1 ether);
        bytes32 statement = vault.statement(WEEK, root, 1 ether, INPUTS);
        bytes memory proof = abi.encode(_signatures(statement, 2));
        require(!verifier.verify(other.statement(WEEK, root, 1 ether, INPUTS), proof), "vault replay");
        bytes32 wrongPolicy = keccak256(
            abi.encode(
                vault.SETTLEMENT_TYPEHASH(),
                block.chainid,
                address(vault),
                keccak256("different policy"),
                WEEK,
                root,
                1 ether,
                INPUTS
            )
        );
        require(!verifier.verify(wrongPolicy, proof), "policy replay");
    }

    function testQuorumCanSettleAndHolderCanReceive() public {
        RewardsVault vault = new RewardsVault(address(verifier), POLICY, WEEK);
        vm.deal(address(vault), 3 ether);
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
        bytes32 root = vault.leaf(WEEK, HOLDER, 1 ether);
        bytes32 statement = vault.statement(WEEK, root, 1 ether, INPUTS);
        bytes memory proof = abi.encode(_signatures(statement, 2));
        vault.settle(WEEK, root, 1 ether, INPUTS, proof);
        vault.claim(WEEK, HOLDER, 1 ether, new bytes32[](0));
        require(HOLDER.balance == 1 ether && vault.available() == 2 ether, "reward");
        vm.expectRevert(RewardsVault.InvalidWeek.selector);
        vault.settle(WEEK, root, 1 ether, INPUTS, proof);
    }

    function testNoAdminCanChangeQuorumOrPolicy() public {
        (bool changed,) = address(verifier).call(abi.encodeWithSignature("setValidators(address[3])", validators));
        (bool upgraded,) = address(verifier).call(abi.encodeWithSignature("upgradeTo(address)", address(this)));
        (bool policyChanged,) = address(verifier).call(abi.encodeWithSignature("setPolicyHash(bytes32)", STATEMENT));
        require(!changed && !upgraded && !policyChanged, "mutable verifier");
    }

    function _withValidator(address extra) private view returns (address[3] memory result) {
        result = [validators[0], validators[1], extra];
        for (uint256 i; i < 3; ++i) {
            for (uint256 j = i + 1; j < 3; ++j) {
                if (result[j] < result[i]) (result[i], result[j]) = (result[j], result[i]);
            }
        }
    }

    function _signatures(bytes32 statement, uint256 count) private returns (bytes[] memory signatures) {
        signatures = new bytes[](count);
        bytes32 digest = verifier.attestationDigest(statement);
        for (uint256 i; i < count; ++i) {
            signatures[i] = _sign(keys[i], digest);
        }
    }

    function _sign(uint256 key, bytes32 digest) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, digest);
        return abi.encodePacked(r, s, v);
    }
}
