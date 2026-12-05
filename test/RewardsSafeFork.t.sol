// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {RewardsForwarder} from "../src/RewardsForwarder.sol";
import {RewardsGuard} from "../src/RewardsGuard.sol";

interface RewardsForkVm {
    function createSelectFork(string calldata rpcUrl) external returns (uint256 forkId);
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory value);
    function skip(bool skipTest) external;
    function deal(address account, uint256 balance) external;
    function prank(address sender) external;
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
    function load(address target, bytes32 slot) external view returns (bytes32);
}

interface RewardsTestSafe {
    function setup(address[] calldata, uint256, address, bytes calldata, address, address, uint256, address) external;
    function enableModule(address module) external;
    function disableModule(address previous, address module) external;
    function setGuard(address guard) external;
    function setFallbackHandler(address handler) external;
    function changeThreshold(uint256 threshold) external;
    function getModulesPaginated(address start, uint256 pageSize)
        external
        view
        returns (address[] memory modules, address next);
    function nonce() external view returns (uint256);
    function getTransactionHash(
        address,
        uint256,
        bytes calldata,
        uint8,
        uint256,
        uint256,
        uint256,
        address,
        address,
        uint256
    ) external view returns (bytes32);
    function execTransaction(
        address,
        uint256,
        bytes calldata,
        uint8,
        uint256,
        uint256,
        uint256,
        address,
        address payable,
        bytes calldata
    ) external payable returns (bool);
    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool);
}

interface RewardsSafeFactory {
    function createProxyWithNonce(address singleton, bytes calldata initializer, uint256 saltNonce)
        external
        returns (address);
}

contract RewardsForkVault {
    receive() external payable {}
}

contract RewardsOldModule {
    function spend(RewardsTestSafe safe, address to, uint256 amount) external returns (bool) {
        return safe.execTransactionFromModule(to, amount, "", 0);
    }
}

contract RewardsMigrationBatch {
    function migrate(address oldModule, address forwarder, address guard) external {
        RewardsTestSafe safe = RewardsTestSafe(address(this));
        safe.disableModule(address(1), oldModule);
        safe.enableModule(forwarder);
        safe.setFallbackHandler(address(0));
        safe.setGuard(guard);
    }
}

/// @dev REWARDS_FORK_RPC enables these tests. All deployments and signatures stay in the local fork.
contract RewardsSafeForkTest {
    RewardsForkVm private constant vm = RewardsForkVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address private constant SINGLETON = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    bytes32 private constant GUARD_SLOT = keccak256("guard_manager.guard.address");
    bytes32 private constant FALLBACK_SLOT = keccak256("fallback_manager.handler.address");
    uint256 private constant FIRST_KEY = 0xA11CE;
    uint256 private constant SECOND_KEY = 0xB0B;

    RewardsTestSafe private safe;
    RewardsForkVault private vault;
    RewardsForwarder private forwarder;
    RewardsGuard private guard;
    RewardsOldModule private oldModule;

    function setUp() public {
        string memory rpcUrl = vm.envOr("REWARDS_FORK_RPC", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpcUrl);
        address[] memory owners = new address[](3);
        owners[0] = vm.addr(FIRST_KEY);
        owners[1] = vm.addr(SECOND_KEY);
        owners[2] = vm.addr(0xCAFE);
        bytes memory initializer = abi.encodeCall(
            RewardsTestSafe.setup, (owners, 2, address(0), bytes(""), address(0), address(0), 0, address(0))
        );
        safe = RewardsTestSafe(RewardsSafeFactory(FACTORY).createProxyWithNonce(SINGLETON, initializer, 0));
        vault = new RewardsForkVault();
        forwarder = new RewardsForwarder(address(safe), address(vault));
        guard = new RewardsGuard();
        oldModule = new RewardsOldModule();
        require(
            _execute(address(safe), 0, abi.encodeCall(RewardsTestSafe.enableModule, (address(oldModule))), 0, 0),
            "old module"
        );
        require(
            _execute(address(safe), 0, abi.encodeCall(RewardsTestSafe.setFallbackHandler, (address(oldModule))), 0, 0),
            "old fallback"
        );
        vm.deal(address(safe), 5 ether);
    }

    function testAtomicLockLeavesOnlyForwarderAndGuard() public {
        _lock();
        (address[] memory modules, address next) = safe.getModulesPaginated(address(1), 10);
        require(modules.length == 1 && modules[0] == address(forwarder) && next == address(1), "modules");
        require(address(uint160(uint256(vm.load(address(safe), GUARD_SLOT)))) == address(guard), "guard");
        require(vm.load(address(safe), FALLBACK_SLOT) == bytes32(0), "fallback");
        require(address(uint160(uint256(vm.load(address(safe), bytes32(0))))) == SINGLETON, "singleton");
    }

    function testOwnersCannotRemoveGuard() public {
        _lock();
        _expectBlocked(address(safe), 0, abi.encodeCall(RewardsTestSafe.setGuard, (address(0))), 0, 0);
    }

    function testOwnersCannotWithdrawOrDelegatecall() public {
        _lock();
        _expectBlocked(address(0xBEEF), 1 ether, "", 0, 0);
        _expectBlocked(address(vault), 0, "", 1, 0);
        require(address(safe).balance == 5 ether, "balance");
    }

    function testOwnersCannotChangeConfiguration() public {
        _lock();
        _expectBlocked(address(safe), 0, abi.encodeCall(RewardsTestSafe.enableModule, (address(oldModule))), 0, 0);
        _expectBlocked(address(safe), 0, abi.encodeCall(RewardsTestSafe.changeThreshold, (1)), 0, 0);
        _expectBlocked(address(safe), 0, abi.encodeCall(RewardsTestSafe.setFallbackHandler, (address(oldModule))), 0, 0);
        _expectBlocked(
            address(safe), 0, abi.encodeCall(RewardsTestSafe.disableModule, (address(1), address(forwarder))), 0, 0
        );
    }

    function testOwnerGasRefundCannotEscape() public {
        _lock();
        _expectBlocked(address(vault), 0, "", 0, 1);
        require(address(safe).balance == 5 ether, "refund");
    }

    function testRemovedModuleCannotSpend() public {
        _lock();
        vm.expectRevert(abi.encodeWithSignature("Error(string)", "GS104"));
        oldModule.spend(safe, address(0xBEEF), 1 ether);
        require(address(safe).balance == 5 ether, "module balance");
    }

    function testAnyoneCanForwardExistingAndFutureEth() public {
        _lock();
        vm.prank(address(0xBEEF));
        require(forwarder.forward() == 5 ether, "existing");
        vm.deal(address(this), 1 ether);
        (bool accepted,) = address(safe).call{value: 1 ether}("");
        require(accepted, "future deposit");
        vm.prank(address(0xCAFE));
        require(forwarder.forward() == 1 ether, "future");
        require(address(vault).balance == 6 ether && address(safe).balance == 0, "vault balance");
    }

    function testGuardAloneLeavesOldModuleAbleToSpend() public {
        require(_execute(address(safe), 0, abi.encodeCall(RewardsTestSafe.setGuard, (address(guard))), 0, 0), "guard");
        uint256 before = address(0xBEEF).balance;
        require(oldModule.spend(safe, address(0xBEEF), 1 ether), "module execution");
        require(address(0xBEEF).balance == before + 1 ether, "guard bypass");
    }

    function _lock() private {
        RewardsMigrationBatch batch = new RewardsMigrationBatch();
        require(
            _execute(
                address(batch),
                0,
                abi.encodeCall(RewardsMigrationBatch.migrate, (address(oldModule), address(forwarder), address(guard))),
                1,
                0
            ),
            "lock"
        );
    }

    function _expectBlocked(address to, uint256 value, bytes memory data, uint8 operation, uint256 gasPrice) private {
        bytes memory signatures = _signatures(to, value, data, operation, gasPrice);
        vm.expectRevert(RewardsGuard.OwnerTransactionsDisabled.selector);
        safe.execTransaction(
            to, value, data, operation, 0, 0, gasPrice, address(0), payable(address(0xBEEF)), signatures
        );
    }

    function _execute(address to, uint256 value, bytes memory data, uint8 operation, uint256 gasPrice)
        private
        returns (bool)
    {
        bytes memory signatures = _signatures(to, value, data, operation, gasPrice);
        return safe.execTransaction(
            to, value, data, operation, 0, 0, gasPrice, address(0), payable(address(0xBEEF)), signatures
        );
    }

    function _signatures(address to, uint256 value, bytes memory data, uint8 operation, uint256 gasPrice)
        private
        returns (bytes memory)
    {
        bytes32 digest = safe.getTransactionHash(
            to, value, data, operation, 0, 0, gasPrice, address(0), address(0xBEEF), safe.nonce()
        );
        (uint8 firstV, bytes32 firstR, bytes32 firstS) = vm.sign(FIRST_KEY, digest);
        (uint8 secondV, bytes32 secondR, bytes32 secondS) = vm.sign(SECOND_KEY, digest);
        if (vm.addr(FIRST_KEY) < vm.addr(SECOND_KEY)) {
            return abi.encodePacked(firstR, firstS, firstV, secondR, secondS, secondV);
        }
        return abi.encodePacked(secondR, secondS, secondV, firstR, firstS, firstV);
    }
}
