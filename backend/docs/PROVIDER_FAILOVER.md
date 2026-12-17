# Signed provider failover intents

`contracts/escrow/provider_failover/ProviderFailover.sol` accepts only
EIP-712 `FailoverIntent` signatures from its immutable authorized signer. The
signed fields bind the payment, old and replacement provider IDs, sequential
nonce, deadline, and the executor address. Intents expire within one hour;
the contract advances the nonce only after signature verification succeeds.

The backend's `verifyProviderFailoverIntent` uses the same EIP-712 domain
(`AgenticPayProviderFailover`, version `1`, chain ID, and contract address).
Callers must supply the contract's expected nonce and an atomic nonce-consumer
before dispatching the failover. Invalid signatures, stale nonces, expired
intents, and malformed provider IDs are rejected.
