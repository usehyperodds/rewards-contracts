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

/// Tries to call back into the swapper while the router pays it out, and records what the swapper answered.
contract ReentrantStock is MockStock {
    StockSwapper public swapper;
    bytes public answer;

    function arm(StockSwapper swapper_) external {
        swapper = swapper_;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (address(swapper) != address(0)) {
            StockSwapper target = swapper;
            swapper = StockSwapper(address(0));
            bytes memory route = abi.encodePacked(target.weth(), uint24(3000), address(this));
            (, answer) = address(target)
                .call(abi.encodeCall(StockSwapper.swap, (address(this), route, 1, to, type(uint256).max)));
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

/// Deploys from a contract so the test can predict addresses and expectRevert can wrap `new`.
contract SwapperDeployer {
    function deploy(address router, address[] calldata tokens) external returns (address) {
        return address(new StockSwapper(router, tokens));
    }
}

abstract contract SwapperFixture {
    SwapperVm internal constant vm = SwapperVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address internal constant HOLDER = address(0xB0B);
    uint256 internal constant RATE = 0.4 ether;

    MockWeth internal weth;
    MockRouter internal router;
    StockSwapper internal swapper;
    MockStock internal nvda;
    MockStock internal tsla;
    MockStock internal taxed;
    MockStock internal usdg;

    function deployFixture() internal {
        weth = new MockWeth();
        router = new MockRouter(address(weth));
        nvda = stocked(new MockStock());
        tsla = stocked(new MockStock());
        taxed = stocked(new TaxedStock());
        usdg = new MockStock();
        address[] memory tokens = new address[](3);
        (tokens[0], tokens[1], tokens[2]) = (address(nvda), address(tsla), address(taxed));
        swapper = new StockSwapper(address(router), tokens);
    }

    function stocked(MockStock stock) internal returns (MockStock) {
        stock.mint(address(router), 1e30);
        router.setRate(address(stock), RATE);
        return stock;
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

    function testConstructorReadsWethFromRouterAndAllowsTheList() public {
        require(address(swapper.router()) == address(router), "router");
        require(swapper.weth() == address(weth), "weth");
        require(
            swapper.allowed(address(nvda)) && swapper.allowed(address(tsla)) && swapper.allowed(address(taxed)), "list"
        );
        require(!swapper.allowed(address(usdg)) && !swapper.allowed(address(weth)), "nothing else");

        address[] memory tokens = new address[](2);
        (tokens[0], tokens[1]) = (address(tsla), address(nvda));
        vm.recordLogs();
        new StockSwapper(address(router), tokens);
        SwapperVm.Log[] memory logs = vm.getRecordedLogs();
        require(logs.length == 2, "one event per token");
        for (uint256 i; i < 2; ++i) {
            require(logs[i].topics[0] == StockSwapper.TokenAllowed.selector, "TokenAllowed");
            require(logs[i].topics[1] == bytes32(uint256(uint160(tokens[i]))), "in list order");
        }
    }

    function testConstructorRejectsBadConfiguration() public {
        SwapperDeployer deployer = new SwapperDeployer();
        address noWeth = address(new NoWethRouter());
        address[] memory good = list(address(nvda));
        bytes4 invalidToken = StockSwapper.InvalidToken.selector;

        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(address(0x1234), good);
        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(noWeth, good);
        vm.expectRevert(StockSwapper.InvalidConfiguration.selector);
        deployer.deploy(address(router), new address[](0));
        vm.expectRevert(abi.encodeWithSelector(invalidToken, address(0)));
        deployer.deploy(address(router), list(address(0)));
        vm.expectRevert(abi.encodeWithSelector(invalidToken, address(0x5106)));
        deployer.deploy(address(router), list(address(0x5106)));
        vm.expectRevert(abi.encodeWithSelector(invalidToken, address(weth)));
        deployer.deploy(address(router), list(address(weth)));

        address[] memory twice = new address[](3);
        (twice[0], twice[1], twice[2]) = (address(nvda), address(tsla), address(nvda));
        vm.expectRevert(abi.encodeWithSelector(StockSwapper.DuplicateToken.selector, address(nvda)));
        deployer.deploy(address(router), twice);

        StockSwapper deployed = StockSwapper(deployer.deploy(address(router), good));
        require(deployed.allowed(address(nvda)) && !deployed.allowed(address(tsla)), "valid list deploys");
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

    /// There is no way to recover a stray, so it stays; it must not affect swaps or what they report.
    function testStrayBalancesDoNotAffectSwaps() public {
        vm.deal(address(0xD0), 1 ether);
        vm.startPrank(address(0xD0));
        weth.deposit{value: 1 ether}();
        weth.transfer(address(swapper), 1 ether);
        vm.stopPrank();
        nvda.mint(address(swapper), 3);
        vm.deal(address(swapper), 2);
        require(swap(address(nvda), 1 ether, 1) == 0.4 ether, "reported amount");
        require(
            weth.balanceOf(address(swapper)) == 1 ether && nvda.balanceOf(address(swapper)) == 3, "strays untouched"
        );
        require(address(swapper).balance == 2, "forced ETH untouched");
    }

    function testSwapCannotBeReentered() public {
        ReentrantStock evil = ReentrantStock(address(stocked(new ReentrantStock())));
        swapper = new StockSwapper(address(router), list(address(evil)));
        evil.arm(swapper);
        swap(address(evil), 1 ether, 1);
        require(
            keccak256(evil.answer()) == keccak256(abi.encodeWithSelector(StockSwapper.ReentrantCall.selector)),
            "reentry refused"
        );
        require(evil.balanceOf(HOLDER) == 0.4 ether && holdsNothing(address(evil)), "outer swap intact");
    }

    /// Any amount, minimum and recipient (the payer included, with or without a balance already), one or two hops,
    /// with or without a transfer tax: the swap succeeds exactly when the recipient's gain covers the minimum.
    function testFuzzSwapPaysOnlyTheRecipient(
        uint96 amount,
        uint64 rate,
        uint96 prior,
        uint96 minOut,
        address recipient,
        bool isTaxed,
        bool twoHop
    ) public {
        vm.assume(amount > 0 && rate > 0 && minOut > 0);
        vm.assume(uint160(recipient) > 2 && recipient != address(swapper) && recipient != address(router));
        MockStock stock = isTaxed ? taxed : nvda;
        vm.assume(recipient != address(stock));
        router.setRate(address(stock), rate);
        uint256 routed = uint256(amount) * rate / 1 ether;
        uint256 delivered = isTaxed ? routed - routed / 100 : routed;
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
            require(HOLDER.balance == 0, "payer paid");
            require(holdsNothing(address(stock)), "swapper empty");
        } catch {
            require(minOut > delivered, "refused a swap that delivers the minimum");
        }
    }
}

/// Random swaps, refusals, dry pools and parked balances. Every outcome is checked against a model of what the
/// swapper should have done, so a refusal that should have been a swap (or the reverse) breaks the run.
contract SwapperHandler {
    SwapperVm private constant vm = SwapperVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    StockSwapper private immutable swapper;
    MockRouter private immutable router;
    MockStock[3] private stocks;
    address[4] private recipients = [address(0xA1), address(0xA2), address(0xA3), address(0xA4)];

    bool public broken;
    uint256 public paid;
    uint256 public swaps;
    uint256 public refusals;

    MockStock private immutable middle;

    constructor(StockSwapper swapper_, MockRouter router_, MockStock[3] memory stocks_, MockStock middle_) {
        swapper = swapper_;
        router = router_;
        stocks = stocks_;
        middle = middle_;
    }

    function recipient(uint256 i) external view returns (address) {
        return recipients[i];
    }

    function swap(uint96 amount, uint8 to, uint8 which, uint8 slack, uint8 late, bool twoHop) external {
        MockStock stock = stocks[which % 3];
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
        MockStock offList = stocked(new MockStock());
        handler = new SwapperHandler(swapper, router, [nvda, tsla, offList], usdg);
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
