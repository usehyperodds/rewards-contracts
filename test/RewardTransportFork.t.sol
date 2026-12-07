// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {CreRewardRelay} from "../src/CreRewardRelay.sol";
import {RewardMessage} from "../src/RewardMessage.sol";
import {TestCreForwarder} from "./RewardTransport.t.sol";

interface TransportForkVm {
    function createSelectFork(string calldata rpcUrl, uint256 blockNumber) external returns (uint256);
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory);
    function skip(bool) external;
    function deal(address, uint256) external;
}

interface ObservedCcipRouter {
    function isChainSupported(uint64 selector) external view returns (bool);
    function getOnRamp(uint64 selector) external view returns (address);
}

/// @dev REWARDS_BASE_FORK_RPC enables a local fork; this never broadcasts a real message or transaction.
contract RewardTransportForkTest {
    TransportForkVm private constant vm = TransportForkVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    /// @dev A pinned block, because load-balanced RPCs may not serve their newest head yet.
    uint256 private constant BLOCK = 66_621_831;
    address private constant BASE_ROUTER = 0x881e3A65B4d4a04dD529061dd0071cf975F58bCD;
    uint64 private constant RH_SELECTOR = 6180753054346818345;
    bytes32 private constant POLICY = keccak256("fork-only-test-policy");
    bytes32 private constant WORKFLOW = keccak256("fork-only-test-workflow");

    function testBaseRouterAcceptsNativeFeeDataOnlyMessageToRobinhood() public {
        string memory rpcUrl = vm.envOr("REWARDS_BASE_FORK_RPC", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpcUrl, BLOCK);
        require(block.chainid == 8453 && block.number == BLOCK, "pinned Base fork");
        require(ObservedCcipRouter(BASE_ROUTER).isChainSupported(RH_SELECTOR), "destination supported");
        require(ObservedCcipRouter(BASE_ROUTER).getOnRamp(RH_SELECTOR).code.length != 0, "onramp deployed");
        TestCreForwarder forwarder = new TestCreForwarder();
        CreRewardRelay relay = new CreRewardRelay(
            CreRewardRelay.Config({
                forwarder: address(forwarder),
                workflowId: WORKFLOW,
                router: BASE_ROUTER,
                destinationSelector: RH_SELECTOR,
                destinationChainId: 4663,
                destinationVerifier: address(0x1234),
                vault: address(0x5678),
                policyHash: POLICY,
                gasLimit: 200_000
            })
        );
        uint64 week = uint64((block.timestamp + 3 days) / 7 days * 7 days - 3 days - 14 days);
        RewardMessage.Settlement memory settlement = RewardMessage.Settlement({
            chainId: 4663,
            vault: address(0x5678),
            policyHash: POLICY,
            week: week,
            root: keccak256("fork-only-root"),
            total: 1 ether,
            inputsHash: keccak256("fork-only-inputs")
        });
        bytes32 statement = keccak256(abi.encode(RewardMessage.TYPEHASH, settlement));
        forwarder.submit(
            relay, abi.encodePacked(WORKFLOW, bytes10("test"), address(0xCAFE), bytes2(0x0001)), abi.encode(settlement)
        );
        uint256 fee = relay.quote(statement);
        require(fee != 0 && fee < 1 ether, "native quote");
        vm.deal(address(this), fee);
        bytes32 messageId = relay.dispatch{value: fee}(statement);
        require(messageId != bytes32(0), "router accepted message");
        require(address(this).balance == 0 && address(relay).balance == 0, "exact caller fee");
    }
}
