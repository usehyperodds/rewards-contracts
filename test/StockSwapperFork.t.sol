// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

import {CcipMessage} from "../src/CcipMessage.sol";
import {RewardMessage} from "../src/RewardMessage.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {StockSwapper} from "../src/StockSwapper.sol";

interface SwapperForkVm {
    function createSelectFork(string calldata rpcUrl) external returns (uint256);
    function envOr(string calldata name, string calldata defaultValue) external returns (string memory);
    function skip(bool skipTest) external;
    function deal(address account, uint256 balance) external;
    function prank(address sender) external;
    function startPrank(address sender) external;
    function stopPrank() external;
    function warp(uint256 timestamp) external;
    function addr(uint256 privateKey) external returns (address);
    function expectRevert(bytes4 selector) external;
    function expectRevert(bytes calldata data) external;
}

interface ForkQuoter {
    function quoteExactInput(bytes memory path, uint256 amountIn)
        external
        returns (uint256 amountOut, uint160[] memory, uint32[] memory, uint256);
}

interface ForkVerifier {
    function router() external view returns (address);
    function sourceSelector() external view returns (uint64);
    function sourceRelay() external view returns (address);
    function ccipReceive(CcipMessage.Received calldata message) external;
}

interface ForkToken {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function deposit() external payable;
}

interface ForkRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function multicall(bytes[] calldata data) external payable returns (bytes[] memory);
    function exactInputSingle(ExactInputSingleParams calldata params) external payable returns (uint256);
}

interface ForkFactory {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address);
}

interface ForkPool {
    function initialize(uint160 sqrtPriceX96) external;
    function token0() external view returns (address);
    function mint(address recipient, int24 tickLower, int24 tickUpper, uint128 amount, bytes calldata data)
        external
        returns (uint256, uint256);
}

/// Plays a wallet that batches atomically (EIP-5792 with atomic support): both calls land or neither does.
contract AtomicBatch {
    receive() external payable {}

    function claimAndSwap(
        RewardsVault vault,
        uint64 week,
        uint256 amount,
        bytes32[] calldata proof,
        StockSwapper swapper,
        address token,
        bytes calldata path,
        uint256 minOut
    ) external returns (uint256) {
        vault.claim(week, payable(address(this)), amount, proof);
        return swapper.swap{value: amount}(token, path, minOut, address(this), block.timestamp);
    }
}

contract PoolToken {
    mapping(address => uint256) public balanceOf;

    constructor(uint256 supply) {
        balanceOf[msg.sender] = supply;
    }

    function transfer(address to, uint256 amount) public virtual returns (bool) {
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

/// A token in a real v3 pool whose payout tries to reenter the swapper and records the answer.
contract ReentrantPoolToken is PoolToken {
    StockSwapper public target;
    bytes public answer;

    constructor(uint256 supply) PoolToken(supply) {}

    function arm(StockSwapper swapper) external {
        target = swapper;
    }

    function transfer(address to, uint256 amount) public override returns (bool) {
        if (address(target) != address(0)) {
            StockSwapper swapper = target;
            target = StockSwapper(address(0));
            bytes memory route = abi.encodePacked(swapper.weth(), uint24(3000), address(this));
            (, answer) = address(swapper)
                .call(abi.encodeCall(StockSwapper.swap, (address(this), route, 1, to, type(uint256).max)));
        }
        return super.transfer(to, amount);
    }
}

/// Claims a week from the live RewardsVault on a Robinhood Chain fork and buys real stock tokens with it.
/// @dev Everything happens in the local fork, at the RPC's latest block; pin one by pointing REWARDS_FORK_RPC at
/// `anvil --fork-block-number`. Holders are fresh keys: anvil's default accounts carry EIP-7702 delegations on chain
/// 4663. The settlement is delivered by pranking the verifier's CCIP router. Expected amounts come from QuoterV2 at
/// the fork's state, so the test holds as prices move.
contract StockSwapperForkTest {
    SwapperForkVm private constant vm = SwapperForkVm(address(uint160(uint256(keccak256("hevm cheat code")))));
    address private constant ROUTER = 0xCaf681a66D020601342297493863E78C959E5cb2;
    address private constant QUOTER = 0x33e885eD0Ec9bF04EcfB19341582aADCb4c8A9E7;
    address private constant FACTORY = 0x1f7d7550B1b028f7571E69A784071F0205FD2EfA;
    address private constant WETH = 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73;
    address private constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address private constant SAFE = 0x6d3B1F3af426360E00eBAb2c0E42B1b5392a947f;
    RewardsVault private constant VAULT = RewardsVault(payable(0x76F831c33759508f5E703e3e5658C941eA332A85));
    bytes32 private constant VAULT_CODEHASH = 0x86a1a0747fdb1958941c1e37614b195f18dba10207b09b3deb781af087f365b9;
    address private constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
    address private constant TSLA = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d;
    address private constant SPY = 0x117cc2133c37B721F49dE2A7a74833232B3B4C0C;
    address private constant AAPL = 0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9;
    bytes32 private constant INPUTS = keccak256("fork-only-inputs");

    event log_named_uint(string key, uint256 val);

    StockSwapper private swapper;
    AtomicBatch private batch;
    uint64 private week;
    address[3] private holders;
    uint256[4] private amounts = [uint256(0.05 ether), 0.03 ether, 0.02 ether, 0.04 ether];
    bytes32[2][4] private proofs;
    address[3] private stocks = [NVDA, TSLA, SPY];
    uint256 private routerEth;
    uint256 private routerUsdg;

    function path(address token) private pure returns (bytes memory) {
        if (token == TSLA) return abi.encodePacked(WETH, uint24(100), USDG, uint24(500), TSLA);
        return abi.encodePacked(WETH, uint24(500), token);
    }

    function pair(bytes32 a, bytes32 b) private pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function proof(uint256 i) private view returns (bytes32[] memory p) {
        p = new bytes32[](2);
        p[0] = proofs[i][0];
        p[1] = proofs[i][1];
    }

    function setUp() public {
        string memory rpcUrl = vm.envOr("REWARDS_FORK_RPC", string(""));
        if (bytes(rpcUrl).length == 0) {
            vm.skip(true);
            return;
        }
        vm.createSelectFork(rpcUrl);
        require(block.chainid == 4663 && address(VAULT).codehash == VAULT_CODEHASH, "live vault on Robinhood Chain");

        swapper = new StockSwapper(ROUTER, SAFE);
        require(swapper.weth() == WETH, "router's WETH");
        address[] memory allowlist = new address[](3);
        (allowlist[0], allowlist[1], allowlist[2]) = (NVDA, TSLA, SPY);
        vm.prank(SAFE);
        swapper.setAllowed(allowlist, true);

        batch = new AtomicBatch();
        address[4] memory payees;
        for (uint256 i; i < 3; ++i) {
            holders[i] = vm.addr(uint256(keccak256(abi.encode("stock-swapper fork holder", i))));
            require(holders[i].code.length == 0 && holders[i].balance == 0, "fresh holder");
            payees[i] = holders[i];
        }
        payees[3] = address(batch);
        settle(payees);
        routerEth = ROUTER.balance;
        routerUsdg = ForkToken(USDG).balanceOf(ROUTER);
    }

    function settle(address[4] memory payees) private {
        week = VAULT.nextWeek();
        bytes32[4] memory leaves;
        uint256 total;
        for (uint256 i; i < 4; ++i) {
            leaves[i] = VAULT.leaf(week, payees[i], amounts[i]);
            total += amounts[i];
        }
        bytes32 left = pair(leaves[0], leaves[1]);
        bytes32 right = pair(leaves[2], leaves[3]);
        bytes32 root = pair(left, right);
        proofs[0] = [leaves[1], right];
        proofs[1] = [leaves[0], right];
        proofs[2] = [leaves[3], left];
        proofs[3] = [leaves[2], left];

        uint256 ended = uint256(week) + 7 days + 6 hours;
        if (block.timestamp < ended) vm.warp(ended);
        ForkVerifier verifier = ForkVerifier(address(VAULT.verifier()));
        RewardMessage.Settlement memory settlement =
            RewardMessage.Settlement(block.chainid, address(VAULT), VAULT.policyHash(), week, root, total, INPUTS);
        CcipMessage.Received memory message = CcipMessage.Received(
            keccak256("fork-only-message"),
            verifier.sourceSelector(),
            abi.encode(verifier.sourceRelay()),
            abi.encode(settlement),
            new CcipMessage.TokenAmount[](0)
        );
        vm.prank(verifier.router());
        verifier.ccipReceive(message);

        address funder = vm.addr(uint256(keccak256("stock-swapper fork funder")));
        vm.deal(funder, total);
        vm.prank(funder);
        (bool funded,) = address(VAULT).call{value: total}("");
        require(funded && VAULT.available() >= total, "vault funded");
        VAULT.settle(week, root, total, INPUTS, "");
    }

    function claim(uint256 i) private {
        vm.prank(holders[i]);
        VAULT.claim(week, payable(holders[i]), amounts[i], proof(i));
        require(VAULT.claimed(week, holders[i]) && holders[i].balance == amounts[i], "claimed");
    }

    function quote(address token, uint256 amount) private returns (uint256 out) {
        (out,,,) = ForkQuoter(QUOTER).quoteExactInput(path(token), amount);
    }

    function requireNothingLeft() private view {
        require(address(swapper).balance == 0, "swapper ETH");
        require(ForkToken(WETH).balanceOf(address(swapper)) == 0, "swapper WETH");
        require(ForkToken(WETH).allowance(address(swapper), ROUTER) == 0, "router allowance");
        require(ROUTER.balance == routerEth && ForkToken(USDG).balanceOf(ROUTER) == routerUsdg, "router unchanged");
        address[5] memory tokens = [NVDA, TSLA, SPY, AAPL, USDG];
        for (uint256 i; i < tokens.length; ++i) {
            require(ForkToken(tokens[i]).balanceOf(address(swapper)) == 0, "swapper token");
        }
    }

    function testClaimThenBuyThreeStocks() public {
        for (uint256 i; i < 3; ++i) {
            address holder = holders[i];
            address stock = stocks[i];
            claim(i);
            uint256 expected = quote(stock, amounts[i]);
            uint256 before = ForkToken(stock).balanceOf(holder);
            vm.prank(holder);
            uint256 out = swapper.swap{value: amounts[i]}(
                stock, path(stock), expected * 99 / 100, holder, block.timestamp + 10 minutes
            );
            emit log_named_uint(i == 0 ? "NVDA" : i == 1 ? "TSLA" : "SPY", out);
            require(out == expected && ForkToken(stock).balanceOf(holder) - before == out, "holder got the quote");
            require(holder.balance == 0, "whole reward spent");
            requireNothingLeft();
        }
    }

    function testAtomicBatchUndoesClaimWhenSwapFails() public {
        uint256 expected = quote(NVDA, amounts[3]);
        bytes32[] memory p = proof(3);
        bytes memory route = path(NVDA);

        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InsufficientOutput.selector, expected, expected + 1));
        batch.claimAndSwap(VAULT, week, amounts[3], p, swapper, NVDA, route, expected + 1);

        uint256 out = batch.claimAndSwap(VAULT, week, amounts[3], p, swapper, NVDA, route, expected);
        require(out == expected && ForkToken(NVDA).balanceOf(address(batch)) == out, "batch bought NVDA");
        require(VAULT.claimed(week, address(batch)) && address(batch).balance == 0, "claimed and spent");
        requireNothingLeft();
    }

    function testRejectsBadSwaps() public {
        claim(0);
        address holder = holders[0];
        uint256 amount = amounts[0];
        uint256 expected = quote(NVDA, amount);
        bytes memory toNvda = path(NVDA);
        bytes memory toTsla = path(TSLA);
        bytes memory toAapl = path(AAPL);
        uint256 deadline = block.timestamp + 10 minutes;
        vm.startPrank(holder);

        vm.expectRevert(abi.encodeWithSelector(StockSwapper.InsufficientOutput.selector, expected, expected + 1));
        swapper.swap{value: amount}(NVDA, toNvda, expected + 1, holder, deadline);

        vm.expectRevert(abi.encodeWithSelector(StockSwapper.TokenNotAllowed.selector, AAPL));
        swapper.swap{value: amount}(AAPL, toAapl, 1, holder, deadline);

        vm.expectRevert(StockSwapper.InvalidPath.selector);
        swapper.swap{value: amount}(NVDA, toTsla, 1, holder, deadline);

        vm.expectRevert(StockSwapper.Expired.selector);
        swapper.swap{value: amount}(NVDA, toNvda, 1, holder, block.timestamp - 1);

        vm.stopPrank();
        requireNothingLeft();
    }

    /// Anyone can leave ETH or USDG in the router; neither may block or feed a swap.
    function testBalancesParkedInTheRouterDoNotBlockSwaps() public {
        address parker = vm.addr(uint256(keccak256("stock-swapper fork parker")));
        vm.deal(parker, 0.06 ether);
        vm.startPrank(parker);
        ForkRouter(ROUTER).multicall{value: 0.05 ether}(new bytes[](0));
        ForkRouter(ROUTER).exactInputSingle{value: 0.01 ether}(
            ForkRouter.ExactInputSingleParams(WETH, USDG, 100, ROUTER, 0.01 ether, 1, 0)
        );
        vm.stopPrank();
        routerEth = ROUTER.balance;
        routerUsdg = ForkToken(USDG).balanceOf(ROUTER);
        require(routerEth >= 0.05 ether && routerUsdg > 0, "parked");

        claim(0);
        uint256 expected = quote(NVDA, amounts[0]);
        vm.prank(holders[0]);
        uint256 out = swapper.swap{value: amounts[0]}(NVDA, path(NVDA), expected, holders[0], block.timestamp);
        require(out == expected, "one hop at the quote");

        claim(1);
        expected = quote(TSLA, amounts[1]);
        vm.prank(holders[1]);
        out = swapper.swap{value: amounts[1]}(TSLA, path(TSLA), expected, holders[1], block.timestamp);
        require(out == expected, "two hops through USDG at the quote");
        requireNothingLeft();
    }

    function testRejectsDryLaterPool() public {
        PoolToken middle = new PoolToken(1_000 ether);
        PoolToken stock = new PoolToken(1_000 ether);
        vm.deal(address(this), 1_000 ether);
        ForkToken(WETH).deposit{value: 1_000 ether}();
        pool(WETH, address(middle), -887_220, 887_220, 100 ether);
        pool(address(middle), address(stock), -60, 60, 1e15);
        allow(address(stock));

        claim(1);
        bytes memory route = abi.encodePacked(WETH, uint24(3000), address(middle), uint24(3000), address(stock));
        (uint256 quoted,,,) = ForkQuoter(QUOTER).quoteExactInput(route, amounts[1]);
        require(quoted > 0, "the quote hides the shortfall");
        vm.prank(holders[1]);
        vm.expectRevert(StockSwapper.PartialFill.selector);
        swapper.swap{value: amounts[1]}(address(stock), route, quoted, holders[1], block.timestamp);
        requireNothingLeft();
    }

    function testRejectsDryFirstPool() public {
        PoolToken stock = new PoolToken(1_000 ether);
        vm.deal(address(this), 1_000 ether);
        ForkToken(WETH).deposit{value: 1_000 ether}();
        // One-sided liquidity on the side a WETH buy moves into, so the pool runs dry part way.
        bool wethFirst = WETH < address(stock);
        pool(WETH, address(stock), wethFirst ? int24(-60) : int24(0), wethFirst ? int24(0) : int24(60), 1 ether);
        allow(address(stock));

        claim(1);
        bytes memory route = abi.encodePacked(WETH, uint24(3000), address(stock));
        (uint256 quoted,,,) = ForkQuoter(QUOTER).quoteExactInput(route, amounts[1]);
        require(quoted > 0, "the quote hides the shortfall");
        vm.prank(holders[1]);
        vm.expectRevert(StockSwapper.PartialFill.selector);
        swapper.swap{value: amounts[1]}(address(stock), route, quoted, holders[1], block.timestamp);
        requireNothingLeft();
    }

    function testRejectsReentryFromPoolPayout() public {
        ReentrantPoolToken evil = new ReentrantPoolToken(1_000 ether);
        vm.deal(address(this), 1_000 ether);
        ForkToken(WETH).deposit{value: 1_000 ether}();
        pool(WETH, address(evil), -887_220, 887_220, 100 ether);
        allow(address(evil));
        evil.arm(swapper);

        claim(1);
        address holder = holders[1];
        vm.prank(holder);
        uint256 out = swapper.swap{value: amounts[1]}(
            address(evil), abi.encodePacked(WETH, uint24(3000), address(evil)), 1, holder, block.timestamp
        );
        require(
            keccak256(evil.answer()) == keccak256(abi.encodeWithSelector(StockSwapper.ReentrantCall.selector)),
            "reentry refused"
        );
        require(out > 0 && evil.balanceOf(holder) == out && evil.balanceOf(address(swapper)) == 0, "outer swap done");
        requireNothingLeft();
    }

    function allow(address token) private {
        address[] memory allowlist = new address[](1);
        allowlist[0] = token;
        vm.prank(SAFE);
        swapper.setAllowed(allowlist, true);
    }

    /// A fresh 0.3% pool at price 1, funded by this contract through the mint callback.
    function pool(address a, address b, int24 lower, int24 upper, uint128 liquidity) private {
        address created = ForkFactory(FACTORY).createPool(a, b, 3000);
        ForkPool(created).initialize(2 ** 96);
        ForkPool(created).mint(address(this), lower, upper, liquidity, abi.encode(a, b));
    }

    function uniswapV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata data) external {
        (address a, address b) = abi.decode(data, (address, address));
        (address token0, address token1) = a < b ? (a, b) : (b, a);
        ForkToken(token0).transfer(msg.sender, owed0);
        ForkToken(token1).transfer(msg.sender, owed1);
    }
}
