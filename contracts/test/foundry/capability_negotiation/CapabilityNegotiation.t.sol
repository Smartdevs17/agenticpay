// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {CapabilityNegotiation} from "../../../escrow/capability_negotiation/CapabilityNegotiation.sol";

interface VmCapabilityNegotiation {
    function addr(uint256 privateKey) external returns (address);
    function sign(uint256 privateKey, bytes32 digest) external returns (uint8 v, bytes32 r, bytes32 s);
    function warp(uint256 timestamp) external;
    function assume(bool condition) external;
    function expectRevert(bytes calldata revertData) external;
}

/// Unit and fuzz tests for the signed capability negotiation (#1832).
/// Run with `make test-capability-negotiation`.
contract CapabilityNegotiationTest {
    VmCapabilityNegotiation private constant vm =
        VmCapabilityNegotiation(address(uint160(uint256(keccak256("hevm cheat code")))));

    uint256 private constant PAYER_KEY = 0xA11CE;
    uint256 private constant PAYEE_KEY = 0xB0B;
    uint256 private constant MALLORY_KEY = 0xBAD;
    uint256 private constant SECP256K1_ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141;
    uint256 private constant NOW = 1_799_990_000;
    bytes32 private constant ESCROW =
        bytes32(uint256(0x1111111111111111111111111111111111111111111111111111111111111111));

    CapabilityNegotiation private negotiation;
    address private payer;
    address private payee;

    function setUp() external {
        vm.warp(NOW);
        negotiation = new CapabilityNegotiation();
        payer = vm.addr(PAYER_KEY);
        payee = vm.addr(PAYEE_KEY);
    }

    // ── helpers ──────────────────────────────────────────────────────────────

    function _offer() private view returns (CapabilityNegotiation.CapabilityOffer memory) {
        return CapabilityNegotiation.CapabilityOffer({
            escrowId: ESCROW,
            payer: payer,
            payee: payee,
            capabilities: negotiation.CAP_PARTIAL_RELEASE() | negotiation.CAP_BATCH_PAYOUT(),
            maxBatchSize: 100,
            maxPayoutPerItem: 1_000_000_000,
            nonce: 0,
            deadline: 1_800_000_000
        });
    }

    function _sign(uint256 key, CapabilityNegotiation.CapabilityOffer memory offer) private returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, negotiation.hashOffer(offer));
        return abi.encodePacked(r, s, v);
    }

    function _accept(CapabilityNegotiation.CapabilityOffer memory offer) private {
        negotiation.acceptOffer(offer, _sign(PAYER_KEY, offer), _sign(PAYEE_KEY, offer));
    }

    // ── happy path ───────────────────────────────────────────────────────────

    function testAcceptsOfferSignedByBothParties() external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        _accept(offer);

        CapabilityNegotiation.Negotiated memory stored = negotiation.negotiated(ESCROW);
        require(stored.payer == payer && stored.payee == payee, "parties not stored");
        require(stored.capabilities == offer.capabilities, "capabilities not stored");
        require(stored.maxBatchSize == 100 && stored.maxPayoutPerItem == 1_000_000_000, "limits not stored");
        require(negotiation.nextNonce(ESCROW) == 1, "nonce not advanced");
        require(negotiation.hasCapability(ESCROW, negotiation.CAP_BATCH_PAYOUT()), "batch missing");
        require(!negotiation.hasCapability(ESCROW, negotiation.CAP_ARBITRATION()), "arbitration granted");
        require(!negotiation.hasCapability(ESCROW, 0), "zero capability granted");
    }

    /// The digest and signatures below were produced off-chain by
    /// `contracts/batch_payout/capability_negotiation.ts` and `cast wallet sign`,
    /// pinning the TypeScript EIP-712 encoding to this contract.
    function testAcceptsSignaturesProducedOffChain() external {
        require(address(negotiation) == 0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f, "fixture address moved");
        require(block.chainid == 31337, "fixture chain moved");
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        require(
            negotiation.hashOffer(offer) == 0x4f52b79755e897bc81685467069d601eea6867dc14abd4812d80ee38cca44087,
            "digest differs from the TypeScript encoder"
        );
        negotiation.acceptOffer(
            offer,
            hex"eb72206e80a6717f325041569c2d322fbe16883e42833ea0ddd48df31dd372fb7f654fbc3ec804adec455dd52860126fd9601782287c936692dc8301ac9ec78a1c",
            hex"f8b19512fb5d6b2fdb0de4cf1a968f07c5f68478b67889f135a64d8b99b70cd74a67f2f9fa261b4d2401098660c20327440fc9e3a2d92597cb89fb0f66de9b171c"
        );
        require(negotiation.nextNonce(ESCROW) == 1, "off-chain offer not accepted");
    }

    function testRenegotiationNeedsTheNextNonceAndTheSameParties() external {
        _accept(_offer());
        CapabilityNegotiation.CapabilityOffer memory next = _offer();
        next.nonce = 1;
        next.capabilities = negotiation.CAP_MILESTONES();
        next.maxBatchSize = 0;
        _accept(next);
        require(negotiation.negotiated(ESCROW).capabilities == negotiation.CAP_MILESTONES(), "not renegotiated");

        CapabilityNegotiation.CapabilityOffer memory hijack = _offer();
        hijack.nonce = 2;
        hijack.payee = vm.addr(MALLORY_KEY);
        bytes memory payerSig = _sign(PAYER_KEY, hijack);
        bytes memory mallorySig = _sign(MALLORY_KEY, hijack);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.PartyMismatch.selector));
        negotiation.acceptOffer(hijack, payerSig, mallorySig);
    }

    // ── replay, expiry and signatures ────────────────────────────────────────

    function testRejectsReplayOfAnAcceptedOffer() external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        bytes memory payerSig = _sign(PAYER_KEY, offer);
        bytes memory payeeSig = _sign(PAYEE_KEY, offer);
        negotiation.acceptOffer(offer, payerSig, payeeSig);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidNonce.selector, uint256(1)));
        negotiation.acceptOffer(offer, payerSig, payeeSig);
    }

    function testRejectsExpiredAndLongLivedOffers() external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.deadline = NOW;
        bytes memory a = _sign(PAYER_KEY, offer);
        bytes memory b = _sign(PAYEE_KEY, offer);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.OfferExpired.selector));
        negotiation.acceptOffer(offer, a, b);

        offer.deadline = NOW + 1 days + 1;
        a = _sign(PAYER_KEY, offer);
        b = _sign(PAYEE_KEY, offer);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.OfferTooLongLived.selector));
        negotiation.acceptOffer(offer, a, b);
    }

    function testRequiresBothSignaturesInTheRightSlots() external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        bytes memory payerSig = _sign(PAYER_KEY, offer);
        bytes memory payeeSig = _sign(PAYEE_KEY, offer);

        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidSignature.selector, payer));
        negotiation.acceptOffer(offer, payeeSig, payerSig);

        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidSignature.selector, payee));
        negotiation.acceptOffer(offer, payerSig, payerSig);

        bytes memory mallorySig = _sign(MALLORY_KEY, offer);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidSignature.selector, payee));
        negotiation.acceptOffer(offer, payerSig, mallorySig);
    }

    function testRejectsStructurallyInvalidOffers() external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.payee = payer;
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidOffer.selector));

        offer = _offer();
        offer.escrowId = bytes32(0);
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidOffer.selector));

        offer = _offer();
        offer.maxPayoutPerItem = 0;
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidOffer.selector));

        offer = _offer();
        offer.capabilities = 0;
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidOffer.selector));

        offer = _offer();
        offer.capabilities = negotiation.CAP_MILESTONES();
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidBatchSize.selector));
    }

    function _expectInvalid(CapabilityNegotiation.CapabilityOffer memory offer, bytes memory revertData) private {
        bytes memory a = _sign(PAYER_KEY, offer);
        bytes memory b = _sign(PAYEE_KEY, offer);
        vm.expectRevert(revertData);
        negotiation.acceptOffer(offer, a, b);
    }

    // ── fuzz ─────────────────────────────────────────────────────────────────

    function testFuzzRejectsUnknownCapabilityBits(uint32 capabilities) external {
        uint32 unknown = capabilities & ~negotiation.SUPPORTED_CAPABILITIES();
        vm.assume(unknown != 0);
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.capabilities = capabilities;
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.UnsupportedCapability.selector, unknown));
    }

    function testFuzzAcceptsEverySupportedCombination(
        uint32 capabilities,
        uint16 batchSize,
        uint256 maxPayout,
        uint32 lifetime
    ) external {
        capabilities = capabilities & negotiation.SUPPORTED_CAPABILITIES();
        vm.assume(capabilities != 0 && maxPayout != 0);
        bool batch = capabilities & negotiation.CAP_BATCH_PAYOUT() != 0;
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.capabilities = capabilities;
        offer.maxBatchSize = batch ? uint16(1 + (batchSize % negotiation.MAX_BATCH_SIZE())) : 0;
        offer.maxPayoutPerItem = maxPayout;
        offer.deadline = NOW + 1 + (uint256(lifetime) % 1 days);
        _accept(offer);
        require(negotiation.negotiated(ESCROW).capabilities == capabilities, "not stored");
    }

    function testFuzzEnforcesBatchSizeBounds(uint16 batchSize) external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.maxBatchSize = batchSize;
        if (batchSize == 0 || batchSize > negotiation.MAX_BATCH_SIZE()) {
            _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidBatchSize.selector));
        } else {
            _accept(offer);
        }
    }

    /// Changing any signed field after signing must invalidate the signatures.
    function testFuzzTamperedFieldBreaksSignatures(uint8 field, uint256 noise) external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        bytes memory payerSig = _sign(PAYER_KEY, offer);
        bytes memory payeeSig = _sign(PAYEE_KEY, offer);

        field = field % 5;
        if (field == 0) {
            offer.escrowId = bytes32(noise);
            vm.assume(offer.escrowId != ESCROW && offer.escrowId != bytes32(0));
        } else if (field == 1) {
            offer.capabilities =
                negotiation.CAP_BATCH_PAYOUT() | uint32(noise % 2 == 0 ? 0 : negotiation.CAP_ARBITRATION());
        } else if (field == 2) {
            offer.maxBatchSize = uint16(1 + (noise % negotiation.MAX_BATCH_SIZE()));
            vm.assume(offer.maxBatchSize != 100);
        } else if (field == 3) {
            offer.maxPayoutPerItem = noise;
            vm.assume(noise != 0 && noise != 1_000_000_000);
        } else {
            offer.deadline = NOW + 1 + (noise % 1 days);
            vm.assume(offer.deadline != 1_800_000_000);
        }
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidSignature.selector, payer));
        negotiation.acceptOffer(offer, payerSig, payeeSig);
    }

    /// Random bytes are never accepted as a signature.
    function testFuzzGarbageSignatureIsRejected(bytes calldata garbage) external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        bytes memory payeeSig = _sign(PAYEE_KEY, offer);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidSignature.selector, payer));
        negotiation.acceptOffer(offer, garbage, payeeSig);
    }

    /// The malleable twin (s' = n - s, flipped v) of a valid signature is rejected.
    function testFuzzHighSSignatureIsRejected(uint256 escrowSeed) external {
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.escrowId = keccak256(abi.encode(escrowSeed));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(PAYER_KEY, negotiation.hashOffer(offer));
        bytes memory twin = abi.encodePacked(r, bytes32(SECP256K1_ORDER - uint256(s)), v == 27 ? uint8(28) : uint8(27));
        require(negotiation.recoverSigner(negotiation.hashOffer(offer), twin) == address(0), "malleable twin recovered");
        bytes memory payeeSig = _sign(PAYEE_KEY, offer);
        vm.expectRevert(abi.encodeWithSelector(CapabilityNegotiation.InvalidSignature.selector, payer));
        negotiation.acceptOffer(offer, twin, payeeSig);
    }

    function testFuzzOnlyTheNextNonceIsAccepted(uint256 nonce) external {
        vm.assume(nonce != 0);
        CapabilityNegotiation.CapabilityOffer memory offer = _offer();
        offer.nonce = nonce;
        _expectInvalid(offer, abi.encodeWithSelector(CapabilityNegotiation.InvalidNonce.selector, uint256(0)));
    }
}
