// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {ISwapRouter02, StockSwapper} from "../src/StockSwapper.sol";

interface SwapperVm {
    function deal(address account, uint256 balance) external;
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function warp(uint256 timestamp) external;
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
    function expectEmit(bool topic1, bool topic2, bool topic3, bool data) external;
    function assume(bool condition) external;
    function recordLogs() external;
    function getRecordedLogs() external returns (Log[] memory logs);
    function computeCreateAddress(address deployer, uint256 nonce) external pure returns (address);

    struct Log {
        bytes32[] topics;
        bytes data;
        address emitter;
    }
}

contract MockWeth {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function deposit() external payable {
        balanceOf[msg.sender] += msg.value;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        allowance[from][msg.sender] -= amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockStock {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) public virtual returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// Takes a 1% cut on every transfer, so the recipient gets less than the pool sent.
contract TaxedStock is MockStock {
    function transfer(address to, uint256 amount) public override returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount - amount / 100;
        return true;
    }
}

/// Returns nothing from transfer, like some older tokens.
contract BoollessToken {
    mapping(address => uint256) public balanceOf;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function transfer(address to, uint256 amount) external {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
    }
}

contract FalseToken is MockStock {
    function transfer(address, uint256) public pure override returns (bool) {
        return false;
    }
}

contract RevertingToken is MockStock {
    function transfer(address, uint256) public pure override returns (bool) {
        revert("paused");
    }
}

/// Tries to call back into the swapper while the router pays it out, and records what the swapper answered.
contract ReentrantStock is MockStock {
    StockSwapper public swapper;
    bytes public answer;
    bool public sweepInstead;

    function arm(StockSwapper swapper_, bool sweepInstead_) external {
        swapper = swapper_;
        sweepInstead = sweepInstead_;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (address(swapper) != address(0)) {
            StockSwapper target = swapper;
            swapper = StockSwapper(address(0));
            bytes memory call = sweepInstead
                ? abi.encodeCall(StockSwapper.sweep, (target.weth()))
                : abi.encodeCall(
                    StockSwapper.swap,
                    (
                        address(this),
                        abi.encodePacked(target.weth(), uint24(3000), address(this)),
                        1,
                        to,
                        type(uint256).max
                    )
                );
            (, answer) = address(target).call(call);
        }
        return super.transfer(to, amount);
    }
}

/// Stands in for SwapRouter02 and its pools. Like a v3 pool it pays out first, then settles the WETH input the way
/// the router's pay() does: from its own ETH when it holds enough, else pulled from the caller.
contract MockRouter {
    address public immutable WETH9;
    mapping(address token => uint256) public rate;
    uint256 public fillBps = 10_000;
    uint256 public stranded;
    address public payTo;

    constructor(address weth) {
        WETH9 = weth;
    }

    receive() external payable {}

    function setRate(address token, uint256 rate_) external {
        rate[token] = rate_;
    }

    function setFill(uint256 bps) external {
        fillBps = bps;
    }

    /// Leaves this much of the first intermediate token in the router, as a dry second pool would.
    function strand(uint256 amount) external {
        stranded = amount;
    }

    function redirect(address to) external {
        payTo = to;
    }

    function exactInput(ISwapRouter02.ExactInputParams calldata params) external payable returns (uint256 amountOut) {
        bytes calldata path = params.path;
        address tokenOut = address(bytes20(path[path.length - 20:]));
        uint256 used = params.amountIn * fillBps / 10_000;
        amountOut = used * rate[tokenOut] / 1 ether;
        require(amountOut >= params.amountOutMinimum, "Too little received");
        MockStock(tokenOut).transfer(payTo == address(0) ? params.recipient : payTo, amountOut);
        if (path.length > 43 && stranded > 0) MockStock(address(bytes20(path[23:]))).mint(address(this), stranded);
        if (address(this).balance >= used) MockWeth(WETH9).deposit{value: used}();
        else MockWeth(WETH9).transferFrom(msg.sender, address(this), used);
    }
}

contract NoWethRouter {
    function WETH9() external pure returns (address) {
        return address(0xBEEF);
    }
}

contract RejectEth {}

/// Deploys from a contract so the test can predict addresses and expectRevert can wrap `new`.
contract SwapperDeployer {
    function deploy(address router, address admin) external returns (address) {
        return address(new StockSwapper(router, admin));
    }
}

abstract contract SwapperFixture {
    SwapperVm internal constant vm = SwapperVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant ADMIN = address(0xAD);
    address internal constant HOLDER = address(0xB0B);
    uint256 internal constant RATE = 0.4 ether;

    MockWeth internal weth;
    MockRouter internal router;
    StockSwapper internal swapper;
    MockStock internal nvda;
    MockStock internal tsla;
    MockStock internal usdg;

    function deployFixture() internal {
        weth = new MockWeth();
        router = new MockRouter(address(weth));
        swapper = new StockSwapper(address(router), ADMIN);
        nvda = new MockStock();
        tsla = new MockStock();
        usdg = new MockStock();
        for (uint256 i; i < 2; ++i) {
            MockStock stock = i == 0 ? nvda : tsla;
            stock.mint(address(router), 1e30);
            router.setRate(address(stock), RATE);
        }
        address[] memory tokens = new address[](2);
        tokens[0] = address(nvda);
        tokens[1] = address(tsla);
        vm.prank(ADMIN);
        swapper.setAllowed(tokens, true);
    }

    function oneHop(address token) internal view returns (bytes memory) {
        return abi.encodePacked(address(weth), uint24(500), token);
    }

    function twoHops(address token) internal view returns (bytes memory) {
        return abi.encodePacked(address(weth), uint24(100), address(usdg), uint24(3000), token);
    }

    function list(address token) internal pure returns (address[] memory tokens) {
        tokens = new address[](1);
        tokens[0] = token;
    }

    function holdsNothing(address token) internal view returns (bool) {
        return address(swapper).balance == 0 && weth.balanceOf(address(swapper)) == 0
            && MockStock(token).balanceOf(address(swapper)) == 0;
    }
}

contract StockSwapperTest is SwapperFixture {
    function setUp() public {
        deployFixture();
        vm.deal(HOLDER, 100 ether);
        vm.warp(1_800_000_000);
    }

    modifier leavesNothing() {
        _;
        require(holdsNothing(address(nvda)) && holdsNothing(address(tsla)), "swapper kept a balance");
    }

    function swap(address token, uint256 amount, uint256 minOut) private returns (uint256) {
        vm.prank(HOLDER);
        return swapper.swap{value: amount}(token, oneHop(token), minOut, HOLDER, block.timestamp);
    }

    function allow(address token) private {
        vm.prank(ADMIN);
        swapper.setAllowed(list(token), true);
    }

    function testConstructorReadsWethFromRouter() public view {
        require(address(swapper.router()) == address(router), "router");
        require(swapper.weth() == address(weth), "weth");
        require(swapper.admin() == ADMIN, "admin");
    }

    function testConstructorRejectsBadConfiguration() public {
        SwapperDeployer deployer = new SwapperDeployer();
        address noWeth = address(new NoWethRouter());
        address itself = vm.computeCreateAddress(address(deployer), 1);
        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(address(0x1234), ADMIN);
        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(address(router), address(0));
        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(noWeth, ADMIN);
        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(address(router), itself);
        require(deployer.deploy(address(router), ADMIN) == itself, "valid configuration deploys");
    }

    function testSwapPaysRecipientAndKeepsNothing() public leavesNothing {
        address other = address(0xCAFE);
        vm.expectEmit(true, true, true, true);
        emit StockSwapper.Swapped(HOLDER, address(nvda), other, 1 ether, 0.4 ether);
        vm.prank(HOLDER);
        uint256 out =
            swapper.swap{value: 1 ether}(address(nvda), oneHop(address(nvda)), 0.3 ether, other, block.timestamp);
        require(out == 0.4 ether && nvda.balanceOf(other) == 0.4 ether, "recipient paid");
        require(nvda.balanceOf(HOLDER) == 0 && HOLDER.balance == 99 ether, "payer paid only the input");
        require(weth.balanceOf(address(router)) == 1 ether && address(router).balance == 0, "whole input sold");
    }

    function testTwoHopPathPaysRecipient() public leavesNothing {
        bytes memory route = twoHops(address(tsla));
        vm.prank(HOLDER);
        uint256 out = swapper.swap{value: 0.5 ether}(address(tsla), route, 1, HOLDER, block.timestamp);
        require(out == 0.2 ether && tsla.balanceOf(HOLDER) == out, "two hops");
    }

    function testDeadlineIsInclusive() public leavesNothing {
        vm.prank(HOLDER);
        swapper.swap{value: 1 ether}(address(nvda), oneHop(address(nvda)), 1, HOLDER, block.timestamp);
        vm.prank(HOLDER);
        vm.expectRevert(StockSwapper.Expired.selector);
        swapper.swap{value: 1 ether}(address(nvda), oneHop(address(nvda)), 1, HOLDER, block.timestamp - 1);
    }

    function testRejectsZeroValueAndZeroMinimum() public {
        vm.expectRevert(StockSwapper.InvalidAmount.selector);
        swap(address(nvda), 0, 1);
        vm.expectRevert(StockSwapper.InvalidMinOut.selector);
        swap(address(nvda), 1 ether, 0);
    }

    function testRejectsBadRecipient() public {
        bytes memory p = oneHop(address(nvda));
        address[5] memory bad = [address(0), address(1), address(2), address(swapper), address(router)];
        vm.startPrank(HOLDER);
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(StockSwapper.InvalidRecipient.selector);
            swapper.swap{value: 1 ether}(address(nvda), p, 1, bad[i], block.timestamp);
        }
        vm.stopPrank();
    }

    function testRejectsTokenOffTheAllowlist() public {
        MockStock other = new MockStock();
        other.mint(address(router), 1e30);
        router.setRate(address(other), RATE);
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.TokenNotAllowed.selector, address(other)));
        swap(address(other), 1 ether, 1);
    }

    function testRejectsPathThatDoesNotEndInToken() public {
        bytes memory toTsla = oneHop(address(tsla));
        vm.prank(HOLDER);
        vm.expectRevert(StockSwapper.InvalidPath.selector);
        swapper.swap{value: 1 ether}(address(nvda), toTsla, 1, HOLDER, block.timestamp);
    }

    function testRejectsPathThatDoesNotStartAtWeth() public {
        bytes memory fromTsla = abi.encodePacked(address(tsla), uint24(500), address(nvda));
        vm.prank(HOLDER);
        vm.expectRevert(StockSwapper.InvalidPath.selector);
        swapper.swap{value: 1 ether}(address(nvda), fromTsla, 1, HOLDER, block.timestamp);
    }

    function testRejectsMalformedPathLengths() public {
        bytes memory full = oneHop(address(nvda));
        bytes[7] memory bad = [
            bytes(""),
            abi.encodePacked(uint64(1)),
            abi.encodePacked(address(weth)),
            abi.encodePacked(address(weth), address(nvda)),
            abi.encodePacked(full, uint8(0)),
            abi.encodePacked(address(weth), uint24(500), uint8(0), address(nvda)),
            abi.encodePacked(address(weth), uint24(500), address(tsla), uint16(500), address(nvda))
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.prank(HOLDER);
            vm.expectRevert(StockSwapper.InvalidPath.selector);
            swapper.swap{value: 1 ether}(address(nvda), bad[i], 1, HOLDER, block.timestamp);
        }
    }

    function testRejectsMinimumAboveOutput() public {
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InsufficientOutput.selector, 0.4 ether, 0.4 ether + 1));
        swap(address(nvda), 1 ether, 0.4 ether + 1);
    }

    function testMinimumCountsWhatTheRecipientReceives() public {
        TaxedStock taxed = new TaxedStock();
        taxed.mint(address(router), 1e30);
        router.setRate(address(taxed), RATE);
        allow(address(taxed));
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InsufficientOutput.selector, 0.396 ether, 0.4 ether));
        swap(address(taxed), 1 ether, 0.4 ether);
        require(swap(address(taxed), 1 ether, 0.396 ether) == 0.396 ether, "net amount reported");
        require(holdsNothing(address(taxed)), "swapper empty");
    }

    function testRejectsOutputSentElsewhere() public {
        router.redirect(address(0xE11));
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InsufficientOutput.selector, 0, 1));
        swap(address(nvda), 1 ether, 1);
    }

    function testRejectsDryFirstPool() public {
        router.setFill(9_999);
        vm.expectRevert(StockSwapper.PartialFill.selector);
        swap(address(nvda), 1 ether, 1);
    }

    function testRejectsDryLaterPool() public {
        bytes memory route = twoHops(address(tsla));
        router.strand(1);
        vm.prank(HOLDER);
        vm.expectRevert(StockSwapper.PartialFill.selector);
        swapper.swap{value: 1 ether}(address(tsla), route, 1, HOLDER, block.timestamp);
    }

    function testBalancesParkedInTheRouterDoNotBlockSwaps() public leavesNothing {
        vm.deal(address(router), 5 ether);
        usdg.mint(address(router), 7);
        require(swap(address(nvda), 1 ether, 1) == 0.4 ether, "one hop");
        bytes memory route = twoHops(address(tsla));
        vm.prank(HOLDER);
        require(swapper.swap{value: 1 ether}(address(tsla), route, 1, HOLDER, block.timestamp) == 0.4 ether, "two hops");
        require(address(router).balance == 5 ether && usdg.balanceOf(address(router)) == 7, "parked balances untouched");
    }

    function testStrayWethNeitherBlocksSwapsNorStays() public leavesNothing {
        vm.deal(address(0xD0), 1 ether);
        vm.startPrank(address(0xD0));
        weth.deposit{value: 1 ether}();
        weth.transfer(address(swapper), 1 ether);
        vm.stopPrank();
        swap(address(nvda), 1 ether, 1);
        vm.prank(ADMIN);
        require(swapper.sweep(address(weth)) == 1 ether && weth.balanceOf(ADMIN) == 1 ether, "stray returned");
    }

    function testSwapCannotBeReentered() public leavesNothing {
        ReentrantStock evil = new ReentrantStock();
        evil.mint(address(router), 1e30);
        router.setRate(address(evil), RATE);
        allow(address(evil));
        evil.arm(swapper, false);
        swap(address(evil), 1 ether, 1);
        require(
            keccak256(evil.answer()) == keccak256(abi.encodeWithSelector(StockSwapper.ReentrantCall.selector)),
            "reentry refused"
        );
        require(evil.balanceOf(HOLDER) == 0.4 ether && holdsNothing(address(evil)), "outer swap intact");
    }

    function testSweepCannotRunDuringSwap() public {
        ReentrantStock evil = new ReentrantStock();
        StockSwapper evilAdminSwapper = new StockSwapper(address(router), address(evil));
        evil.mint(address(router), 1e30);
        router.setRate(address(evil), RATE);
        vm.prank(address(evil));
        evilAdminSwapper.setAllowed(list(address(evil)), true);
        evil.arm(evilAdminSwapper, true);
        vm.prank(HOLDER);
        evilAdminSwapper.swap{value: 1 ether}(address(evil), oneHop(address(evil)), 1, HOLDER, block.timestamp);
        require(
            keccak256(evil.answer()) == keccak256(abi.encodeWithSelector(StockSwapper.ReentrantCall.selector)),
            "sweep refused"
        );
        require(
            address(evilAdminSwapper).balance == 0 && weth.balanceOf(address(evilAdminSwapper)) == 0, "swapper empty"
        );
    }

    function testOnlyAdminEditsTheAllowlist() public {
        address[] memory tokens = list(address(nvda));
        vm.expectRevert(StockSwapper.Unauthorized.selector);
        swapper.setAllowed(tokens, false);
        vm.prank(HOLDER);
        vm.expectRevert(StockSwapper.Unauthorized.selector);
        swapper.setAllowed(tokens, false);
    }

    function testAllowlistChangesEmitAndTakeEffect() public leavesNothing {
        vm.expectEmit(true, false, false, true);
        emit StockSwapper.AllowlistUpdated(address(nvda), false);
        vm.prank(ADMIN);
        swapper.setAllowed(list(address(nvda)), false);
        require(!swapper.allowed(address(nvda)), "removed");
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.TokenNotAllowed.selector, address(nvda)));
        swap(address(nvda), 1 ether, 1);

        allow(address(nvda));
        swap(address(nvda), 1 ether, 1);
    }

    function testAllowlistRejectsNonTokens() public {
        vm.startPrank(ADMIN);
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InvalidToken.selector, address(0x5106)));
        swapper.setAllowed(list(address(0x5106)), true);
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InvalidToken.selector, address(weth)));
        swapper.setAllowed(list(address(weth)), true);
        vm.stopPrank();
    }

    function testAllowlistSkipsEntriesAlreadySet() public {
        MockStock spy = new MockStock();
        address[] memory tokens = new address[](4);
        (tokens[0], tokens[1], tokens[2], tokens[3]) = (address(nvda), address(spy), address(spy), address(tsla));
        vm.recordLogs();
        vm.prank(ADMIN);
        swapper.setAllowed(tokens, true);
        SwapperVm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 1 && logs[0].topics[1] == bytes32(uint256(uint160(address(spy)))), "one real change");
        require(swapper.allowed(address(spy)) && swapper.allowed(address(nvda)), "all allowed");

        vm.recordLogs();
        vm.prank(ADMIN);
        swapper.setAllowed(list(address(0x5106)), false);
        require(vm.getRecordedLogs().length == 0, "removing an unknown address is a no-op");
    }

    function testSweepReturnsStraysToAdminOnly() public leavesNothing {
        vm.deal(address(swapper), 0.3 ether);
        nvda.mint(address(swapper), 5 ether);
        BoollessToken old = new BoollessToken();
        old.mint(address(swapper), 7);

        vm.prank(HOLDER);
        vm.expectRevert(StockSwapper.Unauthorized.selector);
        swapper.sweep(address(nvda));

        vm.startPrank(ADMIN);
        vm.expectEmit(true, false, false, true);
        emit StockSwapper.Swept(address(0), 0.3 ether);
        require(swapper.sweep(address(0)) == 0.3 ether, "eth");
        vm.expectEmit(true, false, false, true);
        emit StockSwapper.Swept(address(nvda), 5 ether);
        require(swapper.sweep(address(nvda)) == 5 ether, "token");
        require(swapper.sweep(address(old)) == 7, "boolless token");
        vm.stopPrank();
        require(ADMIN.balance == 0.3 ether && nvda.balanceOf(ADMIN) == 5 ether && old.balanceOf(ADMIN) == 7, "admin");
        require(old.balanceOf(address(swapper)) == 0, "swept");
    }

    function testSweepRevertsWhenTheTransferFails() public {
        FalseToken refuses = new FalseToken();
        refuses.mint(address(swapper), 5);
        RevertingToken paused = new RevertingToken();
        paused.mint(address(swapper), 5);
        vm.startPrank(ADMIN);
        vm.expectRevert(StockSwapper.TransferFailed.selector);
        swapper.sweep(address(refuses));
        vm.expectRevert(StockSwapper.TransferFailed.selector);
        swapper.sweep(address(paused));
        vm.stopPrank();

        address refuser = address(new RejectEth());
        StockSwapper refusingAdminSwapper = new StockSwapper(address(router), refuser);
        vm.deal(address(refusingAdminSwapper), 1);
        vm.prank(refuser);
        vm.expectRevert(StockSwapper.TransferFailed.selector);
        refusingAdminSwapper.sweep(address(0));
    }

    /// Any amount, minimum and recipient (the payer included, with or without a balance already), one or two hops,
    /// with or without a transfer tax: the swap succeeds exactly when the recipient's gain covers the minimum.
    function testFuzzSwapPaysOnlyTheRecipient(
        uint96 amount,
        uint64 rate,
        uint96 prior,
        uint96 minOut,
        address recipient,
        bool taxed,
        bool twoHop
    ) public {
        vm.assume(amount > 0 && rate > 0 && minOut > 0);
        vm.assume(uint160(recipient) > 2 && recipient != address(swapper) && recipient != address(router));
        MockStock stock = nvda;
        if (taxed) {
            stock = new TaxedStock();
            stock.mint(address(router), 1e30);
            allow(address(stock));
        }
        vm.assume(recipient != address(stock) && recipient != ADMIN);
        router.setRate(address(stock), rate);
        uint256 routed = uint256(amount) * rate / 1 ether;
        uint256 delivered = taxed ? routed - routed / 100 : routed;
        uint256 routerBefore = stock.balanceOf(address(router));
        vm.assume(routed <= routerBefore);
        stock.mint(recipient, prior);
        bytes memory route = twoHop ? twoHops(address(stock)) : oneHop(address(stock));
        vm.deal(HOLDER, amount);

        vm.prank(HOLDER);
        try swapper.swap{value: amount}(address(stock), route, minOut, recipient, block.timestamp) returns (
            uint256 out
        ) {
            require(minOut <= delivered && out == delivered, "accepted exactly what arrived");
            require(stock.balanceOf(recipient) == uint256(prior) + delivered, "recipient");
            require(routerBefore - stock.balanceOf(address(router)) == routed, "only the recipient gained");
            require(recipient == HOLDER || stock.balanceOf(HOLDER) == 0, "payer got nothing");
            require(stock.balanceOf(ADMIN) == 0 && HOLDER.balance == 0, "admin got nothing, payer paid");
            require(holdsNothing(address(stock)), "swapper empty");
        } catch {
            require(minOut > delivered, "refused a swap that delivers the minimum");
        }
    }
}

/// Random swaps, refusals, dry pools and allowlist edits. Every outcome is checked against a model of what the
/// swapper should have done, so a refusal that should have been a swap (or the reverse) breaks the run.
contract SwapperHandler {
    SwapperVm private constant vm = SwapperVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    StockSwapper private immutable swapper;
    MockRouter private immutable router;
    MockStock[2] private stocks;
    address private immutable admin;
    address[4] private recipients = [address(0xA1), address(0xA2), address(0xA3), address(0xA4)];

    bool public broken;
    uint256 public paid;
    uint256 public swaps;
    uint256 public refusals;

    MockStock private immutable middle;

    constructor(
        StockSwapper swapper_,
        MockRouter router_,
        MockStock first,
        MockStock second,
        MockStock middle_,
        address admin_
    ) {
        swapper = swapper_;
        router = router_;
        stocks = [first, second];
        middle = middle_;
        admin = admin_;
    }

    function recipient(uint256 i) external view returns (address) {
        return recipients[i];
    }

    function swap(uint96 amount, uint8 to, bool second, uint8 slack, uint8 late, bool twoHop) external {
        MockStock stock = stocks[second ? 1 : 0];
        address payee = recipients[to % 4];
        address payer = address(uint160(0xF000 + to));
        uint256 value = uint256(amount % 1e24) + 1;
        uint256 expected = value * router.fillBps() / 10_000 * 0.4 ether / 1 ether;
        uint256 minOut = slack % 4 == 0 ? expected + 1 : expected == 0 ? 1 : expected;
        bool expired = late % 8 == 0;
        bool dry = router.fillBps() != 10_000 || (twoHop && router.stranded() > 0);
        bool ok = swapper.allowed(address(stock)) && !expired && minOut <= expected && !dry;
        bytes memory route = twoHop
            ? abi.encodePacked(swapper.weth(), uint24(100), address(middle), uint24(3000), address(stock))
            : abi.encodePacked(swapper.weth(), uint24(500), address(stock));
        uint256 deadline = expired ? block.timestamp - 1 : block.timestamp;
        vm.deal(payer, value);
        vm.prank(payer);
        try swapper.swap{value: value}(address(stock), route, minOut, payee, deadline) returns (uint256 out) {
            if (!ok || out != expected) broken = true;
            paid += out;
            ++swaps;
        } catch {
            if (ok) broken = true;
            ++refusals;
        }
    }

    function toggle(bool second) external {
        MockStock stock = stocks[second ? 1 : 0];
        address[] memory tokens = new address[](1);
        tokens[0] = address(stock);
        bool next = !swapper.allowed(address(stock));
        vm.prank(admin);
        swapper.setAllowed(tokens, next);
    }

    function setFill(uint8 dry) external {
        router.setFill(dry % 4 == 0 ? 9_000 : 10_000);
    }

    function setStrand(uint8 dry) external {
        router.strand(dry % 4 == 0 ? 1 : 0);
    }

    /// Leaves ETH or the intermediate token in the router, which must change nothing.
    function park(uint64 amount, bool token) external {
        if (token) middle.mint(address(router), amount);
        else vm.deal(address(router), address(router).balance + amount);
    }
}

contract StockSwapperInvariantTest is SwapperFixture {
    SwapperHandler private handler;
    uint256 private minted;

    function setUp() public {
        deployFixture();
        vm.warp(1_800_000_000);
        handler = new SwapperHandler(swapper, router, nvda, tsla, usdg, ADMIN);
        minted = nvda.balanceOf(address(router)) + tsla.balanceOf(address(router));
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    function afterInvariant() public view {
        require(handler.swaps() > 0 && handler.refusals() > 0, "a run never exercised both outcomes");
    }

    function invariantOutcomesMatchTheModel() public view {
        require(!handler.broken(), "a swap or refusal differs from the model");
    }

    function invariantSwapperHoldsNothing() public view {
        require(holdsNothing(address(nvda)) && holdsNothing(address(tsla)), "swapper kept a balance");
    }

    function invariantOutputOnlyReachesRecipients() public view {
        uint256 received;
        for (uint256 i; i < 4; ++i) {
            address payee = handler.recipient(i);
            received += nvda.balanceOf(payee) + tsla.balanceOf(payee);
        }
        uint256 left = nvda.balanceOf(address(router)) + tsla.balanceOf(address(router));
        require(received == handler.paid() && minted - left == received, "output leaked");
    }
}
