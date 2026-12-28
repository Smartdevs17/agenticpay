"""Unit and integration tests for ml-service/app/fraud_signal (Issue #1712)."""

import importlib.util
import math
import sys
import unittest
from pathlib import Path


def _import_fraud_signal_module():
    module_path = Path(__file__).resolve().parent / "__init__.py"
    spec = importlib.util.spec_from_file_location("fraud_signal_pkg", module_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["fraud_signal_pkg"] = mod
    spec.loader.exec_module(mod)
    return mod


fs = _import_fraud_signal_module()


class FakeClock:
    def __init__(self, start: float = 1000.0) -> None:
        self.now = start

    def __call__(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


def _sample_request(**overrides):
    defaults = dict(
        payout_id="po_001",
        batch_id="batch_2026_12",
        tenant_id="tenant_acme",
        recipient_id="rec_001",
        amount_usd=500.0,
        velocity_1h=1,
        account_age_days=180,
        new_beneficiary=False,
        country_risk_score=0.05,
        correlation_id="corr-1",
        trace_id="trace-1",
    )
    defaults.update(overrides)
    return fs.FraudSignalRequest(**defaults)


class FraudSignalGracefulDegradationTests(unittest.TestCase):
    def test_full_evaluation_happy_path_and_contract_payload(self) -> None:
        events = []
        evaluator = fs.FraudSignalEvaluator(
            providers=[
                fs.SignalProviderSpec("ml_model", lambda _r: 0.20, weight=2.0),
                fs.SignalProviderSpec("velocity", lambda _r: 0.35, weight=1.0),
            ],
            on_event=events.append,
        )

        assessment = evaluator.evaluate(_sample_request())
        self.assertEqual(assessment.mode, fs.DegradationMode.FULL)
        self.assertEqual(assessment.decision, fs.FraudDecision.APPROVE)
        self.assertEqual(assessment.confidence, 1.0)
        self.assertAlmostEqual(assessment.risk_score, 0.25, places=4)
        self.assertEqual(assessment.warnings, ())

        payload = assessment.to_contract_payload()
        self.assertEqual(payload["format"], fs.FRAUD_SIGNAL_FORMAT)
        self.assertEqual(payload["itemId"], "po_001")
        self.assertEqual(payload["mode"], "full")
        self.assertEqual(len(payload["readings"]), 2)
        self.assertEqual(events[-1].event, "fraud_signal.evaluated")
        self.assertEqual(evaluator.get_metrics()["full_count"], 1)

    def test_partial_degradation_when_optional_provider_times_out(self) -> None:
        def timeout_scorer(_r):
            raise TimeoutError("upstream timeout")

        evaluator = fs.FraudSignalEvaluator(
            providers=[
                fs.SignalProviderSpec("ml_model", lambda _r: 0.20, weight=3.0),
                fs.SignalProviderSpec("device_fp", timeout_scorer, weight=1.0),
            ],
        )

        assessment = evaluator.evaluate(_sample_request(amount_usd=1000.0))
        self.assertEqual(assessment.mode, fs.DegradationMode.PARTIAL)
        self.assertEqual(assessment.confidence, 0.75)
        self.assertEqual(assessment.decision, fs.FraudDecision.APPROVE)
        self.assertIn("provider:device_fp:timeout", assessment.warnings)

        # High-value payout under partial degradation must escalate to REVIEW (never auto-approve)
        high_value = evaluator.evaluate(_sample_request(payout_id="po_hv", amount_usd=15_000.0))
        self.assertEqual(high_value.mode, fs.DegradationMode.PARTIAL)
        self.assertEqual(high_value.decision, fs.FraudDecision.REVIEW)
        self.assertIn("degraded_high_value_payout:escalated_to_review", high_value.warnings)

    def test_heuristic_fallback_when_all_providers_fail_or_return_nan(self) -> None:
        events = []
        evaluator = fs.FraudSignalEvaluator(
            providers=[
                fs.SignalProviderSpec("ml_model", lambda _r: math.nan, weight=2.0),
                fs.SignalProviderSpec("graph", lambda _r: (_ for _ in ()).throw(RuntimeError("down")), weight=1.0),
            ],
            on_event=events.append,
        )

        low_risk = evaluator.evaluate(_sample_request(amount_usd=200.0))
        self.assertEqual(low_risk.mode, fs.DegradationMode.HEURISTIC_FALLBACK)
        self.assertEqual(low_risk.confidence, 0.45)
        self.assertEqual(low_risk.decision, fs.FraudDecision.APPROVE)
        self.assertIn("heuristic_fallback_active", low_risk.warnings)
        self.assertTrue(any(e.event == "fraud_signal.fallback_activated" for e in events))

        high_risk = evaluator.evaluate(
            _sample_request(
                payout_id="po_risky",
                amount_usd=30_000.0,
                velocity_1h=12,
                account_age_days=2,
                new_beneficiary=True,
                country_risk_score=0.9,
            )
        )
        self.assertEqual(high_risk.mode, fs.DegradationMode.HEURISTIC_FALLBACK)
        self.assertEqual(high_risk.decision, fs.FraudDecision.BLOCK)

    def test_required_provider_failure_forces_fail_safe_review(self) -> None:
        evaluator = fs.FraudSignalEvaluator(
            providers=[
                fs.SignalProviderSpec("sanctions", lambda _r: (_ for _ in ()).throw(RuntimeError("offline")), weight=1.0, required=True),
                fs.SignalProviderSpec("ml_model", lambda _r: 0.05, weight=3.0),
            ],
        )

        assessment = evaluator.evaluate(_sample_request(amount_usd=50.0))
        self.assertEqual(assessment.mode, fs.DegradationMode.FAIL_SAFE_REVIEW)
        self.assertEqual(assessment.decision, fs.FraudDecision.REVIEW)
        self.assertIn("required_provider_unavailable:fail_safe_review", assessment.warnings)
        self.assertEqual(evaluator.get_metrics()["fail_safe_review_count"], 1)

    def test_circuit_breaker_opens_skips_provider_and_recovers_after_cooldown(self) -> None:
        clock = FakeClock()
        calls = {"flaky": 0, "fail": True}
        events = []

        def flaky_scorer(_r):
            calls["flaky"] += 1
            if calls["fail"]:
                raise RuntimeError("503 unavailable")
            return 0.15

        evaluator = fs.FraudSignalEvaluator(
            providers=[
                fs.SignalProviderSpec("ml_model", lambda _r: 0.10, weight=2.0),
                fs.SignalProviderSpec("flaky", flaky_scorer, weight=1.0),
            ],
            policy=fs.DegradationPolicy(circuit_failure_threshold=2, circuit_cooldown_seconds=30.0),
            on_event=events.append,
            clock=clock,
        )

        # Two consecutive failures trip the circuit open
        evaluator.evaluate(_sample_request(payout_id="po_1"))
        evaluator.evaluate(_sample_request(payout_id="po_2"))
        self.assertEqual(calls["flaky"], 2)
        self.assertEqual(evaluator.get_metrics()["circuit_opens"], 1)

        # While open, flaky provider is skipped without calling scorer
        skipped = evaluator.evaluate(_sample_request(payout_id="po_3"))
        self.assertEqual(calls["flaky"], 2)
        self.assertIn("provider:flaky:circuit_open", skipped.warnings)

        # After cooldown elapses and provider recovers, circuit closes cleanly
        clock.advance(31.0)
        calls["fail"] = False
        recovered = evaluator.evaluate(_sample_request(payout_id="po_4"))
        self.assertEqual(calls["flaky"], 3)
        self.assertEqual(recovered.mode, fs.DegradationMode.FULL)
        self.assertTrue(any(e.event == "fraud_signal.circuit_closed" for e in events))

    def test_invalid_inputs_rejected(self) -> None:
        evaluator = fs.FraudSignalEvaluator(providers=[])
        with self.assertRaises(ValueError):
            evaluator.evaluate(_sample_request(amount_usd=-10.0))
        with self.assertRaises(ValueError):
            evaluator.evaluate(_sample_request(country_risk_score=1.5))
        with self.assertRaises(ValueError):
            evaluator.evaluate(_sample_request(payout_id="  "))


if __name__ == "__main__":
    unittest.main()
