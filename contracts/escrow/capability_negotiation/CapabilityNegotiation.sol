// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CapabilityNegotiation
/// @notice Escrow capability negotiation signed by both parties (#1832).
/// @dev An escrow's capabilities (partial release, milestones, batch payout,
///      auto refund, arbitration) and its payout limits used to be set by
///      whoever submitted them. They are now an EIP-712 `CapabilityOffer`
///      that the payer *and* the payee must both sign. Every field is
///      validated before any signature work, unknown capability bits are
///      rejected, offers are single-use per escrow (strictly increasing nonce)
///      and short-lived, and signatures must be canonical (65 bytes, low-s,
///      v = 27/28) so they cannot be mauled into a second valid encoding.
///      Once an escrow is negotiated its payer and payee are fixed, so a
///      renegotiation cannot hand the escrow to different parties.
contract CapabilityNegotiation {
    uint32 public constant CAP_PARTIAL_RELEASE = 1 << 0;
    uint32 public constant CAP_MILESTONES = 1 << 1;
    uint32 public constant CAP_BATCH_PAYOUT = 1 << 2;
    uint32 public constant CAP_AUTO_REFUND = 1 << 3;
    uint32 public constant CAP_ARBITRATION = 1 << 4;
    uint32 public constant SUPPORTED_CAPABILITIES =
        CAP_PARTIAL_RELEASE | CAP_MILESTONES | CAP_BATCH_PAYOUT | CAP_AUTO_REFUND | CAP_ARBITRATION;

    uint16 public constant MAX_BATCH_SIZE = 500;
    uint256 public constant MAX_OFFER_LIFETIME = 1 days;

    uint256 private constant SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 public constant OFFER_TYPEHASH = keccak256(
        "CapabilityOffer(bytes32 escrowId,address payer,address payee,uint32 capabilities,uint16 maxBatchSize,uint256 maxPayoutPerItem,uint256 nonce,uint256 deadline)"
    );
    bytes32 private constant NAME_HASH = keccak256("AgenticPayCapabilityNegotiation");
    bytes32 private constant VERSION_HASH = keccak256("1");

    struct CapabilityOffer {
        bytes32 escrowId;
        address payer;
        address payee;
        uint32 capabilities;
        uint16 maxBatchSize;
        uint256 maxPayoutPerItem;
        uint256 nonce;
        uint256 deadline;
    }

    struct Negotiated {
        address payer;
        address payee;
        uint32 capabilities;
        uint16 maxBatchSize;
        uint256 maxPayoutPerItem;
        uint256 nonce;
    }

    mapping(bytes32 => Negotiated) private _negotiated;
    mapping(bytes32 => uint256) public nextNonce;

    error InvalidOffer();
    error UnsupportedCapability(uint32 unknownBits);
    error InvalidBatchSize();
    error OfferExpired();
    error OfferTooLongLived();
    error InvalidNonce(uint256 expected);
    error PartyMismatch();
    error InvalidSignature(address expectedSigner);

    event CapabilitiesNegotiated(
        bytes32 indexed escrowId,
        address indexed payer,
        address indexed payee,
        uint32 capabilities,
        uint16 maxBatchSize,
        uint256 maxPayoutPerItem,
        uint256 nonce
    );

    /// @notice Accept an offer signed by both the payer and the payee.
    function acceptOffer(CapabilityOffer calldata offer, bytes calldata payerSignature, bytes calldata payeeSignature)
        external
    {
        _validate(offer);

        bytes32 digest = hashOffer(offer);
        if (_recover(digest, payerSignature) != offer.payer) revert InvalidSignature(offer.payer);
        if (_recover(digest, payeeSignature) != offer.payee) revert InvalidSignature(offer.payee);

        nextNonce[offer.escrowId] = offer.nonce + 1;
        _negotiated[offer.escrowId] = Negotiated({
            payer: offer.payer,
            payee: offer.payee,
            capabilities: offer.capabilities,
            maxBatchSize: offer.maxBatchSize,
            maxPayoutPerItem: offer.maxPayoutPerItem,
            nonce: offer.nonce
        });
        emit CapabilitiesNegotiated(
            offer.escrowId,
            offer.payer,
            offer.payee,
            offer.capabilities,
            offer.maxBatchSize,
            offer.maxPayoutPerItem,
            offer.nonce
        );
    }

    /// @notice EIP-712 digest both parties sign; exposed for off-chain parity checks.
    function hashOffer(CapabilityOffer calldata offer) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                OFFER_TYPEHASH,
                offer.escrowId,
                offer.payer,
                offer.payee,
                offer.capabilities,
                offer.maxBatchSize,
                offer.maxPayoutPerItem,
                offer.nonce,
                offer.deadline
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    /// @notice Recover the signer of `digest`, or address(0) for a non-canonical signature.
    function recoverSigner(bytes32 digest, bytes calldata signature) external pure returns (address) {
        return _recover(digest, signature);
    }

    function negotiated(bytes32 escrowId) external view returns (Negotiated memory) {
        return _negotiated[escrowId];
    }

    function hasCapability(bytes32 escrowId, uint32 capability) external view returns (bool) {
        return capability != 0 && _negotiated[escrowId].capabilities & capability == capability;
    }

    function _validate(CapabilityOffer calldata offer) private view {
        if (
            offer.escrowId == bytes32(0) || offer.payer == address(0) || offer.payee == address(0)
                || offer.payer == offer.payee || offer.capabilities == 0 || offer.maxPayoutPerItem == 0
        ) revert InvalidOffer();

        uint32 unknown = offer.capabilities & ~SUPPORTED_CAPABILITIES;
        if (unknown != 0) revert UnsupportedCapability(unknown);

        bool batch = offer.capabilities & CAP_BATCH_PAYOUT != 0;
        if (batch ? (offer.maxBatchSize == 0 || offer.maxBatchSize > MAX_BATCH_SIZE) : offer.maxBatchSize != 0) {
            revert InvalidBatchSize();
        }

        if (offer.deadline <= block.timestamp) revert OfferExpired();
        if (offer.deadline > block.timestamp + MAX_OFFER_LIFETIME) revert OfferTooLongLived();

        uint256 expected = nextNonce[offer.escrowId];
        if (offer.nonce != expected) revert InvalidNonce(expected);

        Negotiated storage current = _negotiated[offer.escrowId];
        if (current.payer != address(0) && (current.payer != offer.payer || current.payee != offer.payee)) {
            revert PartyMismatch();
        }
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
        if (r == bytes32(0) || uint256(s) == 0 || uint256(s) > SECP256K1_HALF_ORDER || (v != 27 && v != 28)) {
            return address(0);
        }
        return ecrecover(digest, v, r, s);
    }
}
