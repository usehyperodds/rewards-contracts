// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {CreRewardRelay, ICreReceiver} from "../src/CreRewardRelay.sol";
import {CcipRewardVerifier} from "../src/CcipRewardVerifier.sol";
import {CcipMessage, ICcipRouter, ICcipReceiver, ICcipReceiverV2} from "../src/CcipMessage.sol";
import {RewardMessage} from "../src/RewardMessage.sol";
import {RewardsVault} from "../src/RewardsVault.sol";

interface TransportVm {
    function deal(address, uint256) external;
    function warp(uint256) external;
    function chainId(uint256) external;
    function prank(address) external;
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
    function expectRevert() external;
    function getNonce(address) external view returns (uint64);
    function computeCreateAddress(address, uint256) external pure returns (address);
}

// Test-only provider mocks deliberately let any caller impersonate a report or message delivery.
contract TestCreForwarder {
    function submit(ICreReceiver receiver, bytes calldata metadata, bytes calldata report) external {
        receiver.onReport(metadata, report);
    }
}

contract TestCcipRouter is ICcipRouter {
    uint256 public constant FEE = 0.01 ether;
    uint64 public lastSelector;
    address public lastSender;
    bytes public lastReceiver;
    bytes public lastData;
    bytes public lastExtraArgs;
    uint256 public sends;
    bool public failSend;
    bool public reenter;
    bool public reentered;

    function getFee(uint64, CcipMessage.Sent calldata) external pure returns (uint256) {
        return FEE;
    }

    function ccipSend(uint64 selector, CcipMessage.Sent calldata message) external payable returns (bytes32) {
        require(!failSend, "test router failure");
        require(msg.value == FEE && message.feeToken == address(0) && message.tokenAmounts.length == 0, "fee or tokens");
        lastSelector = selector;
        lastSender = msg.sender;
        lastReceiver = message.receiver;
        lastData = message.data;
        lastExtraArgs = message.extraArgs;
        ++sends;
        if (reenter) {
            bytes32 statement = keccak256(abi.encodePacked(RewardMessage.TYPEHASH, message.data));
            (reentered,) = msg.sender.call{value: FEE}(abi.encodeCall(CreRewardRelay.dispatch, (statement)));
        }
        return bytes32(sends);
    }

    function configure(bool failSend_, bool reenter_) external {
        failSend = failSend_;
        reenter = reenter_;
    }

    function deliver(ICcipReceiver receiver, CcipMessage.Received calldata message) external {
        receiver.ccipReceive(message);
    }
}

contract RewardTransportTest {
    TransportVm private constant vm = TransportVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 private constant BASE_CHAIN = 8453;
    uint256 private constant RH_CHAIN = 4663;
    uint64 private constant BASE_SELECTOR = 15971525489660198786;
    uint64 private constant RH_SELECTOR = 6180753054346818345;
    uint64 private constant WEEK = 4 days;
    bytes32 private constant POLICY = keccak256("test-only-reward-policy");
    bytes32 private constant WORKFLOW = keccak256("test-only-workflow");
    address private constant HOLDER = address(0xA11CE);
    address private constant PAYER = address(0xB0B);

    TestCreForwarder private forwarder;
    TestCcipRouter private sourceRouter;
    TestCcipRouter private destinationRouter;
    CreRewardRelay private relay;
    CcipRewardVerifier private verifier;
    RewardsVault private vault;
    bytes32 private root;
    bytes32 private statement;

    function setUp() public {
        vm.chainId(BASE_CHAIN);
        forwarder = new TestCreForwarder();
        sourceRouter = new TestCcipRouter();
        destinationRouter = new TestCcipRouter();
        uint256 nonce = vm.getNonce(address(this));
        address predictedVault = vm.computeCreateAddress(address(this), nonce + 1);
        address predictedRelay = vm.computeCreateAddress(address(this), nonce + 2);
        vm.chainId(RH_CHAIN);
        verifier =
            new CcipRewardVerifier(address(destinationRouter), BASE_SELECTOR, predictedRelay, predictedVault, POLICY);
        vault = new RewardsVault(address(verifier), POLICY, WEEK);
        require(address(vault) == predictedVault, "vault prediction");
        root = vault.leaf(WEEK, HOLDER, 1 ether);
        statement = vault.statement(WEEK, root, 1 ether, keccak256("test-inputs"));
        vm.chainId(BASE_CHAIN);
        relay = new CreRewardRelay(config());
        require(address(relay) == predictedRelay, "relay prediction");
        vm.warp(uint256(WEEK) + 7 days + 6 hours);
        vm.deal(address(vault), 10 ether);
        vm.deal(PAYER, 1 ether);
        vm.deal(address(this), 1 ether);
    }

    function config() private view returns (CreRewardRelay.Config memory) {
        return CreRewardRelay.Config({
            forwarder: address(forwarder),
            workflowId: WORKFLOW,
            router: address(sourceRouter),
            destinationSelector: RH_SELECTOR,
            destinationChainId: RH_CHAIN,
            destinationVerifier: address(verifier),
            vault: address(vault),
            policyHash: POLICY,
            gasLimit: 200_000
        });
    }

    function settlement() private view returns (RewardMessage.Settlement memory) {
        return RewardMessage.Settlement(RH_CHAIN, address(vault), POLICY, WEEK, root, 1 ether, keccak256("test-inputs"));
    }

    function metadata() private pure returns (bytes memory) {
        return abi.encodePacked(WORKFLOW, bytes10("test"), address(0xCAFE), bytes2(0x0001));
    }

    function submit() private {
        forwarder.submit(relay, metadata(), abi.encode(settlement()));
    }

    function incoming() private view returns (CcipMessage.Received memory) {
        return CcipMessage.Received({
            messageId: bytes32(uint256(1)),
            sourceChainSelector: BASE_SELECTOR,
            sender: abi.encode(address(relay)),
            data: abi.encode(settlement()),
            destTokenAmounts: new CcipMessage.TokenAmount[](0)
        });
    }

    function deliver(CcipMessage.Received memory message) private {
        vm.chainId(RH_CHAIN);
        destinationRouter.deliver(verifier, message);
    }

    function testRoundTripPaysCommittedHolderAndKeepsFeesSeparate() public {
        submit();
        require(relay.approved(statement) && relay.statements(WEEK) == statement, "source approval");
        uint256 fee = relay.quote(statement);
        vm.prank(PAYER);
        bytes32 id = relay.dispatch{value: fee}(statement);
        require(id == bytes32(uint256(1)) && PAYER.balance == 1 ether - fee, "payer funds fee");
        require(address(vault).balance == 10 ether && address(relay).balance == 0, "reward balance untouched");
        require(sourceRouter.lastSender() == address(relay) && sourceRouter.lastSelector() == RH_SELECTOR, "route");
        require(abi.decode(sourceRouter.lastReceiver(), (address)) == address(verifier), "receiver");
        require(keccak256(sourceRouter.lastData()) == keccak256(abi.encode(settlement())), "report");
        require(
            keccak256(sourceRouter.lastExtraArgs())
                == keccak256(abi.encodePacked(bytes4(0xa69dd4aa), uint32(200_000), bytes4(0), bytes7(0))),
            "finality and gas"
        );
        CcipMessage.Received memory message = incoming();
        message.data = sourceRouter.lastData();
        deliver(message);
        require(verifier.verify(statement, "") && verifier.statements(WEEK) == statement, "destination approval");
        require(!verifier.verify(statement, hex"00"), "unexpected proof");
        vault.settle(WEEK, root, 1 ether, keccak256("test-inputs"), "");
        vm.expectRevert(RewardsVault.InvalidProof.selector);
        vault.claim(WEEK, payable(PAYER), 1 ether, new bytes32[](0));
        vault.claim(WEEK, payable(HOLDER), 1 ether, new bytes32[](0));
        require(HOLDER.balance == 1 ether && vault.available() == 9 ether && vault.reserved() == 0, "holder payment");
    }

    function testProviderInterfacesAndFullFinality() public view {
        require(relay.supportsInterface(0x01ffc9a7) && relay.supportsInterface(type(ICreReceiver).interfaceId), "CRE");
        require(!relay.supportsInterface(0xffffffff), "CRE invalid interface");
        require(verifier.supportsInterface(0x01ffc9a7), "ERC165");
        require(verifier.supportsInterface(type(ICcipReceiver).interfaceId), "CCIP V1");
        require(verifier.supportsInterface(type(ICcipReceiverV2).interfaceId), "CCIP V2");
        require(!verifier.supportsInterface(0xffffffff), "CCIP invalid interface");
        (address[] memory required, address[] memory optional, uint8 threshold, bytes4 finality) =
            verifier.getCCVsAndFinalityConfig(BASE_SELECTOR, abi.encode(address(relay)));
        require(required.length == 0 && optional.length == 0 && threshold == 0 && finality == bytes4(0), "CCV config");
    }

    function testRejectsUntrustedReportCaller() public {
        vm.expectRevert(CreRewardRelay.UnauthorizedForwarder.selector);
        relay.onReport(metadata(), abi.encode(settlement()));
    }

    function testRejectsWrongWorkflowWithSameOwnerAndName() public {
        bytes memory wrong = abi.encodePacked(bytes32(uint256(1)), bytes10("test"), address(0xCAFE), bytes2(0x0001));
        vm.expectRevert(CreRewardRelay.WrongWorkflow.selector);
        forwarder.submit(relay, wrong, abi.encode(settlement()));
    }

    function testRejectsShortOrExtendedMetadata() public {
        bytes memory short = abi.encodePacked(WORKFLOW, bytes10("test"), address(0xCAFE));
        vm.expectRevert(CreRewardRelay.InvalidMetadata.selector);
        forwarder.submit(relay, short, abi.encode(settlement()));
        vm.expectRevert(CreRewardRelay.InvalidMetadata.selector);
        forwarder.submit(relay, bytes.concat(metadata(), hex"00"), abi.encode(settlement()));
    }

    function testFuzzReportRequiresExactMetadataLength(uint8 length) public {
        if (length == 64) return;
        vm.expectRevert(CreRewardRelay.InvalidMetadata.selector);
        forwarder.submit(relay, new bytes(length), abi.encode(settlement()));
    }

    function testSourceRejectsEachWrongDomainField() public {
        RewardMessage.Settlement memory value = settlement();
        value.chainId += 1;
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
        value = settlement();
        value.vault = PAYER;
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
        value = settlement();
        value.policyHash = bytes32(uint256(1));
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
    }

    function testRejectsMalformedReportOrTrailingBytes() public {
        vm.expectRevert(RewardMessage.InvalidReport.selector);
        forwarder.submit(relay, metadata(), hex"1234");
        vm.expectRevert(RewardMessage.InvalidReport.selector);
        forwarder.submit(relay, metadata(), bytes.concat(abi.encode(settlement()), hex"00"));
    }

    function testRejectsMissingInputsInvalidWeekAndInconsistentBudget() public {
        RewardMessage.Settlement memory value = settlement();
        value.inputsHash = bytes32(0);
        vm.expectRevert(RewardMessage.InvalidReport.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
        value = settlement();
        value.week += 1;
        vm.expectRevert(RewardMessage.InvalidReport.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
        value = settlement();
        value.total = 0;
        vm.expectRevert(RewardMessage.InvalidReport.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
        value = settlement();
        value.root = bytes32(0);
        vm.expectRevert(RewardMessage.InvalidReport.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
    }

    function testBothChainsEnforceSixHourWait() public {
        vm.warp(uint256(WEEK) + 7 days + 6 hours - 1);
        vm.expectRevert(RewardMessage.WeekNotEnded.selector);
        forwarder.submit(relay, metadata(), abi.encode(settlement()));
        vm.chainId(RH_CHAIN);
        vm.expectRevert(RewardMessage.WeekNotEnded.selector);
        destinationRouter.deliver(verifier, incoming());
    }

    function testSourceAcceptsIdenticalReportButRejectsConflictingWeek() public {
        submit();
        submit();
        RewardMessage.Settlement memory value = settlement();
        value.inputsHash = keccak256("different inputs");
        vm.expectRevert(CreRewardRelay.ConflictingSettlement.selector);
        forwarder.submit(relay, metadata(), abi.encode(value));
        require(relay.statements(WEEK) == statement, "first report retained");
    }

    function testUnapprovedStatementCannotBeQuotedOrDispatched() public {
        require(!relay.approved(statement), "unapproved");
        vm.expectRevert(CreRewardRelay.UnapprovedSettlement.selector);
        relay.quote(statement);
        vm.expectRevert(CreRewardRelay.UnapprovedSettlement.selector);
        relay.dispatch{value: 0.01 ether}(statement);
    }

    function testExactFeeRequiredEvenWithForcedEth() public {
        submit();
        vm.deal(address(relay), 10 ether);
        vm.expectRevert(abi.encodeWithSelector(CreRewardRelay.IncorrectFee.selector, 0.01 ether, 0));
        relay.dispatch(statement);
        vm.expectRevert(abi.encodeWithSelector(CreRewardRelay.IncorrectFee.selector, 0.01 ether, 0.02 ether));
        relay.dispatch{value: 0.02 ether}(statement);
        relay.dispatch{value: 0.01 ether}(statement);
        require(address(relay).balance == 10 ether, "forced ETH not spent");
    }

    function testAnyoneCanPayForRetransmission() public {
        submit();
        relay.dispatch{value: 0.01 ether}(statement);
        vm.prank(PAYER);
        relay.dispatch{value: 0.01 ether}(statement);
        require(sourceRouter.sends() == 2, "retry");
        deliver(incoming());
        destinationRouter.deliver(verifier, incoming());
        require(verifier.verify(statement, ""), "duplicate delivery");
    }

    function testSendFailureCanBeRetried() public {
        submit();
        sourceRouter.configure(true, false);
        (bool success,) = address(relay).call{value: 0.01 ether}(abi.encodeCall(relay.dispatch, (statement)));
        require(!success && address(relay).balance == 0 && sourceRouter.sends() == 0, "rollback");
        sourceRouter.configure(false, false);
        relay.dispatch{value: 0.01 ether}(statement);
        require(sourceRouter.sends() == 1, "retry after failure");
    }

    function testRouterCannotReenterDispatch() public {
        submit();
        sourceRouter.configure(false, true);
        relay.dispatch{value: 0.01 ether}(statement);
        require(!sourceRouter.reentered() && sourceRouter.sends() == 1, "reentry blocked");
    }

    function testDestinationRejectsUntrustedRouter() public {
        vm.chainId(RH_CHAIN);
        vm.expectRevert(CcipRewardVerifier.UnauthorizedRouter.selector);
        verifier.ccipReceive(incoming());
    }

    function testDestinationRejectsWrongSourceChainOrSender() public {
        vm.chainId(RH_CHAIN);
        CcipMessage.Received memory message = incoming();
        message.sourceChainSelector += 1;
        vm.expectRevert(CcipRewardVerifier.WrongSource.selector);
        destinationRouter.deliver(verifier, message);
        message = incoming();
        message.sender = abi.encode(PAYER);
        vm.expectRevert(CcipRewardVerifier.WrongSource.selector);
        destinationRouter.deliver(verifier, message);
        message.sender = abi.encodePacked(address(relay));
        vm.expectRevert(CcipRewardVerifier.WrongSource.selector);
        destinationRouter.deliver(verifier, message);
        message.sender = bytes.concat(abi.encode(address(relay)), hex"00");
        vm.expectRevert(CcipRewardVerifier.WrongSource.selector);
        destinationRouter.deliver(verifier, message);
    }

    function testDestinationRejectsTokenTransfers() public {
        vm.chainId(RH_CHAIN);
        CcipMessage.Received memory message = incoming();
        message.destTokenAmounts = new CcipMessage.TokenAmount[](1);
        message.destTokenAmounts[0] = CcipMessage.TokenAmount(PAYER, 0);
        vm.expectRevert(CcipRewardVerifier.UnexpectedTokens.selector);
        destinationRouter.deliver(verifier, message);
    }

    function testRejectsNoncanonicalSenderAddress() public {
        vm.chainId(RH_CHAIN);
        CcipMessage.Received memory message = incoming();
        message.sender[0] = 0x01;
        vm.expectRevert();
        destinationRouter.deliver(verifier, message);
        require(!verifier.approved(statement), "no malformed sender approval");
    }

    function testRejectsNoncanonicalReportAddressAndWeek() public {
        bytes memory report = abi.encode(settlement());
        report[32] = 0x01;
        vm.expectRevert();
        forwarder.submit(relay, metadata(), report);
        vm.chainId(RH_CHAIN);
        CcipMessage.Received memory message = incoming();
        message.data = report;
        vm.expectRevert();
        destinationRouter.deliver(verifier, message);

        vm.chainId(BASE_CHAIN);
        report = abi.encode(settlement());
        report[96] = 0x01;
        vm.expectRevert();
        forwarder.submit(relay, metadata(), report);
        vm.chainId(RH_CHAIN);
        message.data = report;
        vm.expectRevert();
        destinationRouter.deliver(verifier, message);
        require(!relay.approved(statement) && !verifier.approved(statement), "no malformed report approval");
    }

    function testDestinationRejectsEachWrongDomainField() public {
        vm.chainId(RH_CHAIN);
        CcipMessage.Received memory message = incoming();
        RewardMessage.Settlement memory value = settlement();
        value.chainId += 1;
        message.data = abi.encode(value);
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        destinationRouter.deliver(verifier, message);
        value = settlement();
        value.vault = PAYER;
        message.data = abi.encode(value);
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        destinationRouter.deliver(verifier, message);
        value = settlement();
        value.policyHash = bytes32(uint256(1));
        message.data = abi.encode(value);
        vm.expectRevert(RewardMessage.WrongDomain.selector);
        destinationRouter.deliver(verifier, message);
    }

    function testDestinationRejectsConflictingSettlement() public {
        deliver(incoming());
        CcipMessage.Received memory message = incoming();
        RewardMessage.Settlement memory value = settlement();
        value.total += 1;
        message.data = abi.encode(value);
        vm.expectRevert(CcipRewardVerifier.ConflictingSettlement.selector);
        destinationRouter.deliver(verifier, message);
        require(verifier.verify(statement, ""), "first approval retained");
    }

    function testChangedChainDisablesBothAdapters() public {
        submit();
        vm.chainId(BASE_CHAIN + 1);
        vm.expectRevert(CreRewardRelay.WrongChain.selector);
        forwarder.submit(relay, metadata(), abi.encode(settlement()));
        vm.expectRevert(CreRewardRelay.WrongChain.selector);
        relay.quote(statement);
        vm.expectRevert(CreRewardRelay.WrongChain.selector);
        relay.dispatch{value: 0.01 ether}(statement);
        deliver(incoming());
        vm.chainId(RH_CHAIN + 1);
        require(!verifier.verify(statement, ""), "no fork replay");
        vm.expectRevert(CcipRewardVerifier.WrongChain.selector);
        destinationRouter.deliver(verifier, incoming());
    }

    function testZeroAllocationCanAdvanceWeek() public {
        RewardMessage.Settlement memory value = settlement();
        value.root = bytes32(0);
        value.total = 0;
        forwarder.submit(relay, metadata(), abi.encode(value));
        CcipMessage.Received memory message = incoming();
        message.data = abi.encode(value);
        deliver(message);
        vault.settle(WEEK, bytes32(0), 0, value.inputsHash, "");
        require(vault.nextWeek() == WEEK + 7 days && vault.available() == 10 ether, "zero round");
    }

    function testFuzzAllocationMatchesVaultStatement(uint128 amount, bytes32 inputs) public {
        if (inputs == bytes32(0)) return;
        RewardMessage.Settlement memory value = settlement();
        value.total = amount;
        value.root = amount == 0 ? bytes32(0) : root;
        value.inputsHash = inputs;
        forwarder.submit(relay, metadata(), abi.encode(value));
        vm.chainId(RH_CHAIN);
        bytes32 digest = vault.statement(WEEK, value.root, amount, inputs);
        require(relay.approved(digest), "same vault commitment");
        CcipMessage.Received memory message = incoming();
        message.data = abi.encode(value);
        destinationRouter.deliver(verifier, message);
        require(verifier.verify(digest, ""), "same destination commitment");
    }

    function testRelayConstructorRejectsMissingTrustAnchorsOrDestination() public {
        CreRewardRelay.Config memory value = config();
        value.forwarder = PAYER;
        vm.expectRevert(CreRewardRelay.InvalidConfig.selector);
        new CreRewardRelay(value);
        value = config();
        value.router = PAYER;
        vm.expectRevert(CreRewardRelay.InvalidConfig.selector);
        new CreRewardRelay(value);
        value = config();
        value.workflowId = bytes32(0);
        vm.expectRevert(CreRewardRelay.InvalidConfig.selector);
        new CreRewardRelay(value);
        value = config();
        value.destinationVerifier = address(0);
        vm.expectRevert(CreRewardRelay.InvalidConfig.selector);
        new CreRewardRelay(value);
        value = config();
        value.vault = address(0);
        vm.expectRevert(CreRewardRelay.InvalidConfig.selector);
        new CreRewardRelay(value);
        value = config();
        value.policyHash = bytes32(0);
        vm.expectRevert(CreRewardRelay.InvalidConfig.selector);
        new CreRewardRelay(value);
    }

    function testVerifierConstructorRejectsMissingTrustAnchorsOrDestination() public {
        vm.expectRevert(CcipRewardVerifier.InvalidConfig.selector);
        new CcipRewardVerifier(PAYER, BASE_SELECTOR, address(relay), address(vault), POLICY);
        vm.expectRevert(CcipRewardVerifier.InvalidConfig.selector);
        new CcipRewardVerifier(address(destinationRouter), 0, address(relay), address(vault), POLICY);
        vm.expectRevert(CcipRewardVerifier.InvalidConfig.selector);
        new CcipRewardVerifier(address(destinationRouter), BASE_SELECTOR, address(0), address(vault), POLICY);
        vm.expectRevert(CcipRewardVerifier.InvalidConfig.selector);
        new CcipRewardVerifier(address(destinationRouter), BASE_SELECTOR, address(relay), address(0), POLICY);
        vm.expectRevert(CcipRewardVerifier.InvalidConfig.selector);
        new CcipRewardVerifier(address(destinationRouter), BASE_SELECTOR, address(relay), address(vault), bytes32(0));
    }
}
