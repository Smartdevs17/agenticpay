# Risk score signing tokens

The edge worker signs risk-score assertions with Ed25519. The backend accepts
only `risk+jwt` tokens whose issuer is `agenticpay-risk-worker`, audience is
`agenticpay-backend`, and scope is exactly `risk:score:write`. Each token binds
the score (0-100), risk record, subject, issue/expiry times, and a unique token
ID. Lifetime is capped at 120 seconds.

Configure the worker with `RISK_SCORE_TOKEN_PRIVATE_KEY` (base64 PKCS#8
Ed25519 private key), `RISK_SCORE_TOKEN_KEY_ID`, and optionally
`RISK_SCORE_TOKEN_TTL_SECONDS`. Configure the matching public key and key ID in
the backend's `RiskScoreTokenVerifier`. The subject's session must carry the
`risk:score:write` role before the edge handler will sign.

The verifier requires a `RiskScoreReplayStore` implementation that atomically
claims each token ID until its expiration. Use a shared store for multi-instance
deployments; a process-local set is not sufficient to prevent cross-instance
replay. Remove retired public keys only after all tokens signed by them have
expired.
