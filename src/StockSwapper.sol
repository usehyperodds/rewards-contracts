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

interface IWETH9 {
    function deposit() external payable;
    function approve(address spender, uint256 amount) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IStockToken {
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice Buys an allowlisted stock token with the ETH sent, along a caller-chosen Uniswap v3 path, for `recipient`.
/// @dev Holds nothing between calls: the whole input must sell and the output goes from the last pool straight to
/// `recipient`. The admin curates the allowlist and can return stray transfers to itself; it cannot touch a swap.
contract StockSwapper {
    ISwapRouter02 public immutable router;
    IWETH9 public immutable weth;
    address public immutable admin;

    mapping(address token => bool) public allowed;

    uint256 private entered;

    event Swapped(
        address indexed payer, address indexed token, address indexed recipient, uint256 amountIn, uint256 amountOut
    );
    event AllowlistUpdated(address indexed token, bool allowed);
    event Swept(address indexed token, uint256 amount);

    error InvalidConfiguration();
    error Unauthorized();
    error ReentrantCall();
    error Expired();
    error InvalidAmount();
    error InvalidRecipient();
    error TokenNotAllowed(address token);
    error InvalidPath();
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error PartialFill();
    error InvalidToken(address token);
    error Unchanged(address token);
    error TransferFailed();

    constructor(address router_, address admin_) {
        if (router_.code.length == 0 || admin_ == address(0) || admin_ == address(this)) revert InvalidConfiguration();
        address weth_ = ISwapRouter02(router_).WETH9();
        if (weth_.code.length == 0) revert InvalidConfiguration();
        router = ISwapRouter02(router_);
        weth = IWETH9(weth_);
        admin = admin_;
    }

    modifier nonReentrant() {
        if (entered != 0) revert ReentrantCall();
        entered = 1;
        _;
        entered = 0;
    }

    modifier onlyAdmin() {
        if (msg.sender != admin) revert Unauthorized();
        _;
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
        if (msg.value == 0 || minOut == 0) revert InvalidAmount();
        if (recipient == address(0) || recipient == address(this)) revert InvalidRecipient();
        if (!allowed[token]) revert TokenNotAllowed(token);
        if (
            path.length < 43 || (path.length - 20) % 23 != 0 || address(bytes20(path[:20])) != address(weth)
                || address(bytes20(path[path.length - 20:])) != token
        ) revert InvalidPath();

        uint256 wethBefore = weth.balanceOf(address(this));
        uint256 balanceBefore = IStockToken(token).balanceOf(recipient);
        weth.deposit{value: msg.value}();
        if (!weth.approve(address(router), msg.value)) revert TransferFailed();
        router.exactInput(ISwapRouter02.ExactInputParams(path, recipient, msg.value, minOut));

        // A pool that runs out of liquidity stops early and the router pulls less than amountIn.
        if (weth.balanceOf(address(this)) != wethBefore) revert PartialFill();
        amountOut = IStockToken(token).balanceOf(recipient) - balanceBefore;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        emit Swapped(msg.sender, token, recipient, msg.value, amountOut);
    }

    function setAllowed(address[] calldata tokens, bool allowed_) external onlyAdmin {
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            if (allowed_ && (token.code.length == 0 || token == address(weth))) revert InvalidToken(token);
            if (allowed[token] == allowed_) revert Unchanged(token);
            allowed[token] = allowed_;
            emit AllowlistUpdated(token, allowed_);
        }
    }

    /// @notice Returns a stray balance (address(0) for ETH) to the admin. Swaps never leave one, so this only
    /// recovers transfers sent here by mistake.
    function sweep(address token) external onlyAdmin nonReentrant returns (uint256 amount) {
        bool success;
        bytes memory result;
        if (token == address(0)) {
            amount = address(this).balance;
            (success,) = admin.call{value: amount}("");
        } else {
            amount = IStockToken(token).balanceOf(address(this));
            // Stray tokens need not return a bool from transfer.
            (success, result) = token.call(abi.encodeCall(IStockToken.transfer, (admin, amount)));
            success = success && (result.length == 0 || abi.decode(result, (bool)));
        }
        if (!success) revert TransferFailed();
        emit Swept(token, amount);
    }
}
