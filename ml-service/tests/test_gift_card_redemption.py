import unittest
from datetime import datetime, timedelta, timezone

from app.gift_card_redemption import GiftCard, quote_redemption


class QuoteRedemptionTests(unittest.TestCase):
    def setUp(self) -> None:
        self.now = datetime(2026, 12, 17, tzinfo=timezone.utc)
        self.card = GiftCard(currency="USD", balance_minor=5000, expires_at=self.now + timedelta(days=1))

    def test_full_redemption(self) -> None:
        result = quote_redemption(self.card, 3000, "usd", now=self.now)

        self.assertTrue(result.ok)
        self.assertEqual(result.decision.status, "approved")
        self.assertEqual(result.decision.redeemed_minor, 3000)
        self.assertEqual(result.decision.remaining_balance_minor, 2000)

    def test_request_above_balance_is_quoted_as_partial(self) -> None:
        result = quote_redemption(self.card, 8000, "USD", now=self.now)

        self.assertTrue(result.ok)
        self.assertEqual(result.decision.status, "partial")
        self.assertEqual(result.decision.redeemed_minor, 5000)
        self.assertEqual(result.decision.remaining_balance_minor, 0)
        self.assertEqual(self.card.balance_minor, 5000)

    def test_rejects_non_positive_or_fractional_amount(self) -> None:
        for amount in (0, -1, 1.5, True):
            with self.subTest(amount=amount):
                result = quote_redemption(self.card, amount, "USD", now=self.now)
                self.assertEqual(result.error.code, "INVALID_AMOUNT")

    def test_rejects_negative_balance(self) -> None:
        result = quote_redemption(GiftCard(currency="USD", balance_minor=-1), 1, "USD", now=self.now)

        self.assertEqual(result.error.code, "INVALID_BALANCE")

    def test_rejects_currency_mismatch(self) -> None:
        result = quote_redemption(self.card, 1, "EUR", now=self.now)

        self.assertEqual(result.error.code, "CURRENCY_MISMATCH")

    def test_rejects_inactive_and_expired_cards(self) -> None:
        inactive = quote_redemption(GiftCard("USD", 10, active=False), 1, "USD", now=self.now)
        expired = quote_redemption(
            GiftCard("USD", 10, expires_at=self.now), 1, "USD", now=self.now
        )

        self.assertEqual(inactive.error.code, "INACTIVE_CARD")
        self.assertEqual(expired.error.code, "EXPIRED_CARD")

    def test_rejects_empty_balance_and_naive_time(self) -> None:
        empty = quote_redemption(GiftCard("USD", 0), 1, "USD", now=self.now)
        naive = quote_redemption(self.card, 1, "USD", now=datetime(2026, 12, 17))
        malformed_currency = quote_redemption(self.card, 1, None, now=self.now)

        self.assertEqual(empty.error.code, "EMPTY_BALANCE")
        self.assertEqual(naive.error.code, "INVALID_TIMESTAMP")
        self.assertEqual(malformed_currency.error.code, "CURRENCY_MISMATCH")

    def test_observer_receives_only_outcome_metadata(self) -> None:
        events: list[tuple[str, dict[str, str | int]]] = []
        observer = lambda event, fields: events.append((event, dict(fields)))

        quote_redemption(self.card, 3000, "USD", now=self.now, observer=observer)
        quote_redemption(self.card, 3000, "EUR", now=self.now, observer=observer)

        self.assertEqual(events[0][0], "gift_card_redemption.quoted")
        self.assertEqual(events[1], ("gift_card_redemption.rejected", {"reason": "CURRENCY_MISMATCH"}))


if __name__ == "__main__":
    unittest.main()