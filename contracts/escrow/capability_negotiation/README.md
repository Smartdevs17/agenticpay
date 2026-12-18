# Signed capability negotiation

Before an escrow can use optional features, the payer and the payee must both
sign an EIP-712 `CapabilityOffer`. `CapabilityNegotiation.sol` verifies the two
signatures and records what was agreed. `contracts/batch_payout/capability_negotiation.ts`
builds and checks the same offers off-chain, and plans batch payouts within the
agreed limits.

## Typed data

Domain: name `AgenticPayCapabilityNegotiation`, version `1`, the chain ID, and
the contract address.

```
CapabilityOffer(bytes32 escrowId,address payer,address payee,uint32 capabilities,
  uint16 maxBatchSize,uint256 maxPayoutPerItem,uint256 nonce,uint256 deadline)
```

| Bit | Capability |
| --- | --- |
| 1 | `PARTIAL_RELEASE` |
| 2 | `MILESTONES` |
| 4 | `BATCH_PAYOUT` |
| 8 | `AUTO_REFUND` |
| 16 | `ARBITRATION` |

## Rules (identical on-chain and off-chain)

- `escrowId` must be non-zero. The payer and payee must be distinct, non-zero
  addresses.
- `capabilities` must be non-zero and use only the bits above
  (`UnsupportedCapability`).
- `BATCH_PAYOUT` requires `1 <= maxBatchSize <= 500` and a non-zero
  `maxPayoutPerItem`. Without it, both fields must be zero (`InvalidBatchSize`).
- `deadline` must be in the future (`OfferExpired`) and at most 1 day ahead
  (`OfferTooLongLived`).
- `nonce` must equal the escrow's next nonce (`InvalidNonce`). Each accepted
  offer advances it, so a signed offer works once.
- Once an escrow is first negotiated, its parties are fixed (`PartyMismatch`).
- Both signatures must be 65 bytes with `v` of 27 or 28, a non-zero `r`, and a
  low `s` (EIP-2). Malleable or zero-address recoveries revert with
  `InvalidSignature(expectedSigner)`.

## Off-chain helper

```ts
import {
  parseCapabilityOffer, capabilityOfferDigest, signCapabilityOffer, planBatchPayout,
} from './capability_negotiation';

const offer = parseCapabilityOffer(untrustedJson, Math.floor(Date.now() / 1000));
const digest = capabilityOfferDigest(offer, { chainId, verifyingContract });
```

The module has no dependencies; it carries its own keccak-256. Its digest is
checked against the Foundry test's fixed vector
(`0x4f52b797…cca44087`, chain 31337), so both sides hash identically.

## Observability

`CapabilitiesNegotiated(escrowId, payer, payee, capabilities, maxBatchSize,
maxPayoutPerItem, nonce)` is emitted for each negotiation, indexed by escrow
and both parties. Index it to audit capability changes per escrow.

## Tests

`make test-capability-negotiation` runs 14 Foundry tests, including 7 fuzz
properties at 500 runs each: signature malleability, capability bits, batch
bounds, nonce, deadline, and party binding. It scopes Foundry to this folder,
because the rest of `contracts/` needs forge-std. `make test-hardening` runs
the 42 TypeScript tests, including a 3000-iteration input fuzz.
