// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract ProviderFailover {
    uint256 public constant MAX_INTENT_LIFETIME = 1 hours;
    uint256 private constant SECP256K1_HALF_ORDER =
        0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant INTENT_TYPEHASH = keccak256(
        "FailoverIntent(bytes32 paymentId,bytes32 fromProvider,bytes32 toProvider,uint256 nonce,uint256 deadline,address executor)"
    );
    bytes32 private constant NAME_HASH = keccak256("AgenticPayProviderFailover");
    bytes32 private constant VERSION_HASH = keccak256("1");

    address public immutable authorizedSigner;
    uint256 public nextNonce;

    error InvalidSigner();
    error InvalidIntent();
    error IntentExpired();
    error IntentTooLongLived();

    event ProviderFailedOver(
        bytes32 indexed paymentId,
        bytes32 indexed fromProvider,
        bytes32 indexed toProvider,
        uint256 nonce,
        address executor
    );

    constructor(address signer) {
        if (signer == address(0)) revert InvalidSigner();
        authorizedSigner = signer;
    }

    function executeFailover(
        bytes32 paymentId,
        bytes32 fromProvider,
        bytes32 toProvider,
        uint256 nonce,
        uint256 deadline,
        address executor,
        bytes calldata signature
    ) external {
        if (
            paymentId == bytes32(0) ||
            fromProvider == bytes32(0) ||
            toProvider == bytes32(0) ||
            fromProvider == toProvider ||
            nonce != nextNonce ||
            executor != msg.sender
        ) revert InvalidIntent();
        if (deadline <= block.timestamp) revert IntentExpired();
        if (deadline > block.timestamp + MAX_INTENT_LIFETIME) revert IntentTooLongLived();

        bytes32 structHash = keccak256(
            abi.encode(INTENT_TYPEHASH, paymentId, fromProvider, toProvider, nonce, deadline, executor)
        );
        bytes32 domainSeparator = keccak256(
            abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this))
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSeparator, structHash));
        if (_recover(digest, signature) != authorizedSigner) revert InvalidSigner();

        nextNonce = nonce + 1;
        emit ProviderFailedOver(paymentId, fromProvider, toProvider, nonce, executor);
    }

    function _recover(bytes32 digest, bytes calldata signature) private pure returns (address) {
        if (signature.length != 65) return address(0);
        bytes32 r;
        bytes32 s;
        uint8 v;
        assembly {
            r := calldataload(signature.offset)
            s := calldataload(add(signature.offset, 32))
            v := byte(0, calldataload(add(signature.offset, 64)))
        }
        if (uint256(s) > SECP256K1_HALF_ORDER || (v != 27 && v != 28)) return address(0);
        return ecrecover(digest, v, r, s);
    }
}
