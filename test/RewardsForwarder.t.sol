// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {RewardsForwarder} from "../src/RewardsForwarder.sol";
import {RewardsGuard} from "../src/RewardsGuard.sol";

interface ForwarderVm {
    function deal(address account, uint256 balance) external;
    function prank(address sender) external;
    function expectRevert(bytes4 selector) external;
}

contract ForwarderSafeStub {
    address public module;
    bool public refuse;

    function configure(address module_, bool refuse_) external {
        module = module_;
        refuse = refuse_;
    }

    function execTransactionFromModule(address to, uint256 value, bytes calldata data, uint8 operation)
        external
        returns (bool)
    {
        require(msg.sender == module && operation == 0, "module");
        if (refuse) return false;
        (bool success,) = to.call{value: value}(data);
        return success;
    }

    receive() external payable {}
}

contract ForwarderReceiver {
    receive() external payable {}
}

contract ForwarderRefuser {
    receive() external payable {
        revert("refused");
    }
}

contract ForwarderReenterer {
    RewardsForwarder public forwarder;
    bool public reentered;
    bytes4 public refusal;

    function configure(RewardsForwarder forwarder_) external {
        forwarder = forwarder_;
    }

    receive() external payable {
        bytes memory result;
        (reentered, result) = address(forwarder).call(abi.encodeCall(RewardsForwarder.forward, ()));
        refusal = bytes4(result);
    }
}

contract RewardsForwarderTest {
    ForwarderVm private constant vm = ForwarderVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    ForwarderSafeStub private safe;
    ForwarderReceiver private vault;
    RewardsForwarder private forwarder;

    function setUp() public {
        safe = new ForwarderSafeStub();
        vault = new ForwarderReceiver();
        forwarder = new RewardsForwarder(address(safe), address(vault));
        safe.configure(address(forwarder), false);
    }

    function testFuzzForwardsOnlyToVault(uint96 amount, address caller) public {
        vm.deal(address(safe), amount);
        vm.prank(caller);
        uint256 sent = forwarder.forward();
        require(sent == amount && address(vault).balance == amount, "vault amount");
        require(address(safe).balance == 0 && address(forwarder).balance == 0, "remaining balance");
        require(forwarder.safe() == address(safe) && forwarder.vault() == address(vault), "destination");
    }

    function testRepeatedFundingCanBeForwardedWithoutOwner() public {
        vm.deal(address(safe), 2 ether);
        forwarder.forward();
        vm.deal(address(safe), 3 ether);
        vm.prank(address(0xBEEF));
        forwarder.forward();
        require(address(vault).balance == 5 ether && address(safe).balance == 0, "funding");
    }

    function testEmptySafeDoesNotCallModule() public {
        safe.configure(address(0), true);
        require(forwarder.forward() == 0, "empty");
    }

    function testExecutionFailureKeepsFundsInSafeAndCanRetry() public {
        vm.deal(address(safe), 1 ether);
        safe.configure(address(forwarder), true);
        vm.expectRevert(RewardsForwarder.ForwardFailed.selector);
        forwarder.forward();
        require(address(safe).balance == 1 ether && address(vault).balance == 0, "failure balance");
        safe.configure(address(forwarder), false);
        require(forwarder.forward() == 1 ether, "retry");
    }

    function testVaultRejectionKeepsFundsInSafe() public {
        ForwarderRefuser refuser = new ForwarderRefuser();
        RewardsForwarder rejected = new RewardsForwarder(address(safe), address(refuser));
        safe.configure(address(rejected), false);
        vm.deal(address(safe), 1 ether);
        vm.expectRevert(RewardsForwarder.ForwardFailed.selector);
        rejected.forward();
        require(address(safe).balance == 1 ether && address(refuser).balance == 0, "refused balance");
    }

    function testReentrantForwardIsRejected() public {
        ForwarderReenterer reenterer = new ForwarderReenterer();
        RewardsForwarder guarded = new RewardsForwarder(address(safe), address(reenterer));
        safe.configure(address(guarded), false);
        reenterer.configure(guarded);
        vm.deal(address(safe), 1 ether);
        require(guarded.forward() == 1 ether, "forward");
        require(!reenterer.reentered(), "reentered");
        require(reenterer.refusal() == RewardsForwarder.ReentrantCall.selector, "refusal");
        require(address(reenterer).balance == 1 ether, "amount");
    }

    function testConstructorRejectsInvalidDestinations() public {
        vm.expectRevert(RewardsForwarder.InvalidConfiguration.selector);
        new RewardsForwarder(address(0), address(vault));
        vm.expectRevert(RewardsForwarder.InvalidConfiguration.selector);
        new RewardsForwarder(address(safe), address(0));
        vm.expectRevert(RewardsForwarder.InvalidConfiguration.selector);
        new RewardsForwarder(address(0xBEEF), address(vault));
        vm.expectRevert(RewardsForwarder.InvalidConfiguration.selector);
        new RewardsForwarder(address(safe), address(0xBEEF));
        vm.expectRevert(RewardsForwarder.InvalidConfiguration.selector);
        new RewardsForwarder(address(safe), address(safe));
    }

    function testGuardInterfaces() public {
        RewardsGuard guard = new RewardsGuard();
        require(guard.supportsInterface(0x01ffc9a7), "ERC165");
        require(guard.supportsInterface(0xe6d7a83a), "guard");
        require(!guard.supportsInterface(0xffffffff), "invalid interface");
        vm.expectRevert(RewardsGuard.OwnerTransactionsDisabled.selector);
        guard.checkAfterExecution(bytes32(0), true);
    }
}
