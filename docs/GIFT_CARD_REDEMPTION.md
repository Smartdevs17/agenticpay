# Gift card redemption quotes

`ml-service/app/gift_card_redemption` contains a deterministic quote function for
gift-card redemption. Amounts are integer minor units, currency comparison is
case-insensitive, and a request larger than the available balance returns a
partial decision capped at the balance. Inactive, expired, empty, malformed, or
currency-mismatched cards are rejected.

The function does not mutate or persist a card. The caller must apply the
returned `remaining_balance_minor` and record the redemption atomically in its
own transaction; this keeps the quote layer independent of storage and avoids
claiming concurrency or idempotency guarantees it cannot provide. Expiry is
exclusive: a card is expired when `now >= expires_at`. Timestamps must be
timezone-aware.

An optional observer receives `gift_card_redemption.quoted` or
`gift_card_redemption.rejected` events with non-sensitive outcome metadata. Do
not include card numbers, customer data, or redemption credentials in observer
fields.

Run the unit tests from the repository root:

```sh
PYTHONPATH=ml-service python3 -m unittest discover -s ml-service/tests -v
```