// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;
interface Vm {
    function createSelectFork(string calldata,uint256) external returns(uint256);
    function prank(address) external;
    function load(address,bytes32) external view returns(bytes32);
    function deal(address,uint256) external;
    function envOr(string calldata,string calldata) external returns(string memory);
    function envOr(string calldata,uint256) external returns(uint256);
    function skip(bool) external;
}
interface Safe {
    function nonce() external view returns(uint256);
    function getThreshold() external view returns(uint256);
    function getOwners() external view returns(address[] memory);
    function getModulesPaginated(address,uint256) external view returns(address[] memory,address);
    function getTransactionHash(address,uint256,bytes calldata,uint8,uint256,uint256,uint256,address,address,uint256) external view returns(bytes32);
    function approveHash(bytes32) external;
    function execTransaction(address,uint256,bytes calldata,uint8,uint256,uint256,uint256,address,address payable,bytes calldata) external payable returns(bool);
    function execTransactionFromModule(address,uint256,bytes calldata,uint8) external returns(bool);
}
interface Forwarder {function safe() external view returns(address);function vault() external view returns(address);function forward() external returns(uint256);}
interface Vault {function verifier() external view returns(address);function policyHash() external view returns(bytes32);function firstWeek() external view returns(uint64);}
contract ActualSafeForkTest {
    Vm constant vm=Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    Safe constant safe=Safe(0x6d3B1F3af426360E00eBAb2c0E42B1b5392a947f);
    address constant OWNER1=0xd2D1aF3508D9d616D0cA2dFD3667ae72dD61af02;
    address constant OWNER2=0xFAF9fE7d8f91dD19307cA744bF383F11590EC119;
    address constant OLD_MODULE=0xAA46724893dedD72658219405185Fb0Fc91e091C;
    address constant MULTISEND=0x9641d764fc13c8B624c04430C7356C1C7C8102e2;
    address constant GUARD=0x27A1a84B0de29D3f8F7080230b02be20f8E56d81;
    address constant FORWARDER=0x5b1c6e8E15Df0751380913e349BCE713C0d80b41;
    address constant VAULT=0xa274669dc2e94391976559233fF2810CaE2C8545;
    address constant VERIFIER=0x8B83322f8e73DFc4Ecaa3b612aEe23C0E30e17e1;
    bytes32 constant POLICY=0x83e49a75357124503f455e319d01b90140675b0340a53539ed7867e55d8820ad;
    bytes32 constant GUARD_SLOT=keccak256("guard_manager.guard.address");
    bytes32 constant FALLBACK_SLOT=keccak256("fallback_manager.handler.address");
    event log_named_uint(string key,uint256 value);
    event log_named_bytes32(string key,bytes32 value);
    function setUp() public {
        string memory rpc=vm.envOr("REWARDS_FORK_RPC",string(""));
        if(bytes(rpc).length==0){vm.skip(true);return;}
        uint256 forkBlock=vm.envOr("REWARDS_FORK_BLOCK",uint256(0));
        require(forkBlock!=0,"explicit RPC fork block required");
        vm.createSelectFork(rpc,forkBlock);
        emit log_named_uint("rpcForkBlock",forkBlock);
        emit log_named_uint("observedChainId",block.chainid);
        require(block.chainid==4663,"Robinhood chain");
        emit log_named_uint("observedEvmBlockNumber",block.number);
        require(safe.nonce()==3 && safe.getThreshold()==2,"reviewed owner state");
        (address[] memory modules,address next)=safe.getModulesPaginated(address(1),100);
        require(modules.length==1 && modules[0]==OLD_MODULE && next==address(1),"reviewed module state");
        require(vm.load(address(safe),GUARD_SLOT)==bytes32(0),"no prior guard");
        require(MULTISEND.codehash==0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939,"canonical multisend");
        require(Forwarder(FORWARDER).safe()==address(safe) && Forwarder(FORWARDER).vault()==VAULT,"forwarder links");
        require(Vault(VAULT).verifier()==VERIFIER && Vault(VAULT).policyHash()==POLICY && Vault(VAULT).firstWeek()==1796601600,"vault links");
        _checkBuilds();
    }
    function _call(bytes memory data) private pure returns(bytes memory) {
        return abi.encodePacked(uint8(0),address(safe),uint256(0),uint256(data.length),data);
    }
    function _batch() private pure returns(bytes memory) {
        bytes memory calls=bytes.concat(
            _call(abi.encodeWithSignature("disableModule(address,address)",address(1),OLD_MODULE)),
            _call(abi.encodeWithSignature("setFallbackHandler(address)",address(0))),
            _call(abi.encodeWithSignature("enableModule(address)",FORWARDER)),
            _call(abi.encodeWithSignature("setGuard(address)",GUARD))
        );
        return abi.encodeWithSignature("multiSend(bytes)",calls);
    }
    function _authorized(address to,uint256 value,bytes memory data,uint8 operation,uint256 gasPrice) private returns(bytes memory signatures) {
        bytes32 hash=safe.getTransactionHash(to,value,data,operation,0,0,gasPrice,address(0),address(0),safe.nonce());
        vm.prank(OWNER1);safe.approveHash(hash);
        vm.prank(OWNER2);safe.approveHash(hash);
        require(OWNER1<OWNER2,"signature sorting");
        return abi.encodePacked(bytes32(uint256(uint160(OWNER1))),bytes32(0),uint8(1),bytes32(uint256(uint160(OWNER2))),bytes32(0),uint8(1));
    }
    function _lock() private {
        bytes memory data=_batch();
        bytes32 hash=safe.getTransactionHash(MULTISEND,0,data,1,0,0,0,address(0),address(0),3);
        bytes memory signatures=_authorized(MULTISEND,0,data,1,0);
        require(safe.execTransaction(MULTISEND,0,data,1,0,0,0,address(0),payable(address(0)),signatures),"atomic lock");
        emit log_named_uint("evmBlockNumber",block.number);
        emit log_named_bytes32("safeTxHash",hash);
        emit log_named_bytes32("batchDataHash",keccak256(data));
    }
    function _blocked(address to,uint256 value,bytes memory data,uint8 operation,uint256 gasPrice) private {
        bytes memory signatures=_authorized(to,value,data,operation,gasPrice);
        (bool success,bytes memory reason)=address(safe).call(abi.encodeCall(Safe.execTransaction,(to,value,data,operation,0,0,gasPrice,address(0),payable(address(0)),signatures)));
        require(!success && reason.length==4 && bytes4(reason)==bytes4(keccak256("OwnerTransactionsDisabled()")),"guard must reject");
    }
    function testExactBatchOnActualSafePreservesEthAndOnlyFixedForwarder() public {
        uint256 beforeBalance=address(safe).balance;
        _lock();
        (address[] memory modules,address next)=safe.getModulesPaginated(address(1),100);
        require(modules.length==1 && modules[0]==FORWARDER && next==address(1),"sole forwarder");
        require(address(uint160(uint256(vm.load(address(safe),GUARD_SLOT))))==GUARD,"guard installed");
        require(vm.load(address(safe),FALLBACK_SLOT)==bytes32(0),"fallback removed");
        require(address(safe).balance==beforeBalance && safe.nonce()==4,"unchanged funds and next nonce");
    }
    function testActualOwnersCannotWithdrawChangeConfigurationDelegateOrRefund() public {
        _lock();
        _blocked(address(0xBEEF),1,"",0,0);
        _blocked(address(safe),0,abi.encodeWithSignature("setGuard(address)",address(0)),0,0);
        _blocked(address(safe),0,abi.encodeWithSignature("enableModule(address)",OLD_MODULE),0,0);
        _blocked(address(safe),0,abi.encodeWithSignature("setFallbackHandler(address)",OLD_MODULE),0,0);
        _blocked(address(safe),0,abi.encodeWithSignature("changeThreshold(uint256)",1),0,0);
        _blocked(MULTISEND,0,_batch(),1,0);
        _blocked(VAULT,0,"",0,1);
    }
    function testOldModuleCannotSpendAfterExactBatch() public {
        _lock();
        vm.prank(OLD_MODULE);
        (bool success,)=address(safe).call(abi.encodeCall(Safe.execTransactionFromModule,(address(0xBEEF),1,bytes(""),0)));
        require(!success,"old module must be disabled");
    }
    function testAnyoneForwardsEntireActualSafeBalanceAndFutureEthOnlyToVault() public {
        _lock();
        uint256 beforeBalance=address(safe).balance;
        uint256 vaultBefore=VAULT.balance;
        require(beforeBalance>0,"existing ETH");
        vm.prank(address(0xBEEF));
        require(Forwarder(FORWARDER).forward()==beforeBalance,"forward actual balance");
        require(address(safe).balance==0 && VAULT.balance==vaultBefore+beforeBalance,"fixed destination");
        vm.deal(address(this),1 ether);
        (bool accepted,)=address(safe).call{value:1 ether}("");require(accepted,"future deposit");
        vm.prank(address(0xCAFE));require(Forwarder(FORWARDER).forward()==1 ether,"forward future ETH");
        require(address(safe).balance==0 && VAULT.balance==vaultBefore+beforeBalance+1 ether,"future fixed destination");
    }
    function _checkBuilds() private view {
        require(GUARD.codehash==0xba7a52d1aa8cd1cd1b6f8de1d0c9942dee55c1b72965aedbb9063d7129d99310,"guard build");
        require(FORWARDER.codehash==0xf6c5beddab63cab36f3bce1d98f9adc6da34c93f38c3666a94f4e83ce23efcc7,"forwarder build");
        require(VAULT.codehash==0x459ae13451b1052578afe0f87b2e18e10ddce49ac9f2dc46699292ff8fa7eca6,"vault build");
        require(VERIFIER.codehash==0xf6fb52e96ca0c6fa48e5180ae28b2a68289ce006d2538544eeed60edc1482718,"verifier build");
    }
}
