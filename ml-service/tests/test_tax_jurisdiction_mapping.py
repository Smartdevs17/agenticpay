import unittest

from app.tax_jurisdiction_mapping import (
    JurisdictionStrategy,
    TaxJurisdictionResolver,
    normalize_country,
    normalize_subdivision,
)


class TaxJurisdictionResolverTests(unittest.TestCase):
    def setUp(self) -> None:
        self.resolver = TaxJurisdictionResolver()

    def test_uses_highest_priority_usable_signal(self) -> None:
        result = self.resolver.resolve(
            {
                "tax_id": {"country": "UK"},
                "billing_address": {"country": "us", "subdivision": "ca"},
                "ip_geo": {"country": "DE"},
            }
        )
        self.assertIsNotNone(result)
        assert result is not None
        self.assertEqual(result.jurisdiction, "GB")
        self.assertEqual(result.source, "tax_id")
        self.assertIsNone(result.subdivision)

    def test_falls_through_to_next_strategy(self) -> None:
        result = self.resolver.resolve(
            {
                "tax_id": {"country": "??"},
                "billing_address": {"country": "us", "subdivision": "us-ca"},
                "ip_geo": {"country": "DE"},
            }
        )
        assert result is not None
        self.assertEqual(result.jurisdiction, "US-CA")
        self.assertEqual(result.source, "billing_address")
        self.assertEqual(result.confidence, "documented")

    def test_returns_none_when_no_signal_resolves(self) -> None:
        self.assertIsNone(self.resolver.resolve({"tax_id": {"country": "XX"}, "ip_geo": {"country": ""}}))
        self.assertIsNone(self.resolver.resolve({}))

    def test_normalizers(self) -> None:
        self.assertEqual(normalize_country(" usa "), "US")
        self.assertEqual(normalize_country("uae"), "AE")
        self.assertIsNone(normalize_country("XYZ"))
        self.assertEqual(normalize_subdivision("US-ca"), "CA")
        self.assertEqual(normalize_subdivision("12"), "12")
        self.assertIsNone(normalize_subdivision("california"))

    def test_custom_strategy_dispatch(self) -> None:
        self.resolver.register(
            JurisdictionStrategy(
                source="merchant_of_record",
                priority=1,
                confidence="documented",
                resolve=lambda _signals: ("jp", None),
            )
        )
        self.assertEqual(self.resolver.sources()[0], "merchant_of_record")
        result = self.resolver.resolve({"tax_id": {"country": "US"}})
        assert result is not None
        self.assertEqual(result.jurisdiction, "JP")
        self.assertEqual(result.source, "merchant_of_record")


if __name__ == "__main__":
    unittest.main()
