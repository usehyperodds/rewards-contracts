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
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice Buys an allowlisted stock token with the ETH sent, along a caller-chosen Uniswap v3 path, for `recipient`.
/// @dev Holds nothing between calls: the router wraps the ETH, the whole input must sell, and the last pool pays
/// `recipient` directly. The admin curates the allowlist and can return stray transfers to itself; it cannot touch a
/// swap.
contract StockSwapper {
    ISwapRouter02 public immutable router;
    address public immutable weth;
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
    error InvalidMinOut();
    error InvalidRecipient();
    error TokenNotAllowed(address token);
    error InvalidPath();
    error InsufficientOutput(uint256 amountOut, uint256 minOut);
    error PartialFill();
    error InvalidToken(address token);
    error TransferFailed();

    constructor(address router_, address admin_) {
        if (router_.code.length == 0 || admin_ == address(0) || admin_ == address(this)) revert InvalidConfiguration();
        address weth_ = ISwapRouter02(router_).WETH9();
        if (weth_.code.length == 0) revert InvalidConfiguration();
        router = ISwapRouter02(router_);
        weth = weth_;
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

        // Paying with ETH rather than WETH: the router settles a WETH hop from its own ETH whenever it holds enough,
        // so ETH parked there would otherwise leave our WETH unspent. The minimum is checked below on what the
        // recipient actually received, which also gives callers the amounts instead of the router's bare string.
        router.exactInput{value: msg.value}(ISwapRouter02.ExactInputParams(path, recipient, msg.value, 0));

        if (address(router).balance != held[0]) revert PartialFill();
        for (uint256 i = 1; i < hops; ++i) {
            if (IERC20(address(bytes20(path[23 * i:]))).balanceOf(address(router)) != held[i]) revert PartialFill();
        }
        amountOut = IERC20(token).balanceOf(recipient) - balanceBefore;
        if (amountOut < minOut) revert InsufficientOutput(amountOut, minOut);
        emit Swapped(msg.sender, token, recipient, msg.value, amountOut);
    }

    /// @notice Adds or removes tokens. Entries already in the requested state are skipped without an event.
    function setAllowed(address[] calldata tokens, bool allowed_) external onlyAdmin {
        for (uint256 i; i < tokens.length; ++i) {
            address token = tokens[i];
            if (allowed_ && (token.code.length == 0 || token == weth)) revert InvalidToken(token);
            if (allowed[token] == allowed_) continue;
            allowed[token] = allowed_;
            emit AllowlistUpdated(token, allowed_);
        }
    }

    /// @notice Returns a stray balance (address(0) for ETH) to the admin. Swaps never leave one, so this only
    /// recovers what was sent here by mistake.
    function sweep(address token) external onlyAdmin nonReentrant returns (uint256 amount) {
        bool success;
        bytes memory result;
        if (token == address(0)) {
            amount = address(this).balance;
            (success,) = admin.call{value: amount}("");
        } else {
            amount = IERC20(token).balanceOf(address(this));
            // Stray tokens need not return a bool from transfer.
            (success, result) = token.call(abi.encodeCall(IERC20.transfer, (admin, amount)));
            success = success && (result.length == 0 || abi.decode(result, (bool)));
        }
        if (!success) revert TransferFailed();
        emit Swept(token, amount);
    }
}
