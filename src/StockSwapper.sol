// SPDX-License-Identifier: MIT
pragma solidity 0.8.36;

interface ISwapRouter02 {
    struct ExactInputParams {
        bytes path;
        address recipient;
        uint256 amountIn;
        uint256 amountOutMinimum;
    }

    function WETH9() external view returns (address);
    function exactInput(ExactInputParams calldata params) external payable returns (uint256 amountOut);
}

interface IERC20 {
    function balanceOf(address account) external view returns (uint256);
}

/// @notice Buys an allowlisted stock token with the ETH sent, along a caller-chosen Uniswap v3 path, for `recipient`.
/// @dev Holds nothing between calls: the router wraps the ETH, the whole input must sell, and the last pool pays
/// `recipient` directly. The allowlist is fixed at deployment and there is no admin; a different list means a new
/// deployment.
contract StockSwapper {
    ISwapRouter02 public immutable router;
    address public immutable weth;

    mapping(address token => bool) public allowed;

    uint256 private entered;

    event TokenAllowed(address indexed token);
    event Swapped(
        address indexed payer, address indexed token, address indexed recipient, uint256 amountIn, uint256 amountOut
    );

    error InvalidConfiguration();
    error InvalidToken(address token);
    error DuplicateToken(address token);
    error ReentrantCall();
    error Expired();
    error InvalidAmount();
    error InvalidMinOut();
    error InvalidRecipient();
    error TokenNotAllowed(address token);
    error InvalidPath();
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error PartialFill();

    constructor(address router_, address[] memory tokens) {
        if (router_.code.length == 0 || tokens.length == 0) revert InvalidConfiguration();
        address weth_ = ISwapRouter02(router_).WETH9();
        if (weth_.code.length == 0) revert InvalidConfiguration();
        router = ISwapRouter02(router_);
        weth = weth_;
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            if (token.code.length == 0 || token == weth_) revert InvalidToken(token);
            if (allowed[token]) revert DuplicateToken(token);
            allowed[token] = true;
            emit TokenAllowed(token);
        }
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    /// @param path Uniswap v3 packed path, WETH first and `token` last.
    /// @param minOut Least amount of `token` the recipient must receive; zero is refused.
    function swap(address token, bytes calldata path, uint256 minOut, address recipient, uint256 deadline)
        external
        payable
        nonReentrant
        returns (uint256 amountOut)
    {
        if (block.timestamp > deadline) revert Expired();
        if (msg.value == 0) revert InvalidAmount();
        if (minOut == 0) revert InvalidMinOut();
        // SwapRouter02 reads recipients 1 and 2 as its caller and itself; output left in the router is anyone's.
        if (uint160(recipient) <= 2 || recipient == address(this) || recipient == address(router)) {
            revert InvalidRecipient();
        }
        if (!allowed[token]) revert TokenNotAllowed(token);
        if (
            path.length < 43 || (path.length - 20) % 23 != 0 || address(bytes20(path[:20])) != weth
                || address(bytes20(path[path.length - 20:])) != token
        ) revert InvalidPath();

        // A pool that runs dry stops early and leaves its input in the router: ETH on the first hop, the
        // intermediate token on later ones. QuoterV2 reports the same short amount, so minOut alone misses it.
        uint256 hops = (path.length - 20) / 23;
        uint256[] memory held = new uint256[](hops);
        held[0] = address(router).balance;
        for (uint256 i = 1; i < hops; ++i) {
            held[i] = IERC20(address(bytes20(path[23 * i:]))).balanceOf(address(router));
        }
        uint256 balanceBefore = IERC20(token).balanceOf(recipient);

        // Send ETH: the router settles a WETH hop from its own ETH first, so pre-wrapped WETH could sit unspent.
        // amountOutMinimum is 0; the check below runs on the recipient's balance and reports both amounts.
        router.exactInput{value: msg.value}(ISwapRouter02.ExactInputParams(path, recipient, msg.value, 0));

        if (address(router).balance != held[0]) revert PartialFill();
        for (uint256 i = 1; i < hops; ++i) {
            if (IERC20(address(bytes20(path[23 * i:]))).balanceOf(address(router)) != held[i]) revert PartialFill();
        }
        amountOut = IERC20(token).balanceOf(recipient) - balanceBefore;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        emit Swapped(msg.sender, token, recipient, msg.value, amountOut);
    }
}
