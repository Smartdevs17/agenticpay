import unittest


def _import_chargeback_module():
    import importlib.util
    from pathlib import Path

    module_path = Path(__file__).resolve().parent / "__init__.py"
    spec = importlib.util.spec_from_file_location("chargeback_record_pkg", module_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    import sys

    sys.modules["chargeback_record_pkg"] = mod
    spec.loader.exec_module(mod)
    return mod


cb = _import_chargeback_module()


class ChargebackRecordRolloutTests(unittest.TestCase):
    def test_deterministic_bucket_and_allow_deny_precedence(self) -> None:
        b1 = cb.compute_rollout_bucket("tenant-acme-01")
        b2 = cb.compute_rollout_bucket("tenant-acme-01")
        self.assertEqual(b1, b2)
        self.assertGreaterEqual(b1, 0)
        self.assertLess(b1, 100)

        events = []
        engine = cb.ChargebackRecordRolloutEngine(
            policy=cb.RolloutPolicy(
                stage=cb.RolloutStage.CANARY,
                percentage=0,
                allowlist=frozenset({"tenant-allow", "tenant-both"}),
                denylist=frozenset({"tenant-both"}),
            ),
            on_event=events.append,
        )

        allowed = engine.evaluate(
            cb.ChargebackFeatures(
                chargeback_id="cb_001",
                tenant_id="tenant-allow",
                amount_usd=1500.0,
                reason_code="fraudulent",
                prior_disputes_90d=2,
                has_delivery_proof=False,
                has_avs_match=False,
            )
        )
        self.assertTrue(allowed.exposed)
        self.assertEqual(allowed.reason, "tenant_allowlisted")
        self.assertEqual(allowed.risk_band, "critical")
        self.assertEqual(allowed.recommended_action, "escalate_representment")

        denied = engine.evaluate(
            cb.ChargebackFeatures(
                chargeback_id="cb_002",
                tenant_id="tenant-both",
                amount_usd=100.0,
                reason_code="duplicate",
            )
        )
        self.assertFalse(denied.exposed)
        self.assertEqual(denied.reason, "tenant_denylisted")
        self.assertIsNone(denied.risk_score)
        self.assertEqual(len(events), 2)

    def test_auto_rollback_trips_kill_switch_on_error_budget_breach(self) -> None:
        events = []
        engine = cb.ChargebackRecordRolloutEngine(
            policy=cb.RolloutPolicy(
                stage=cb.RolloutStage.GA,
                max_error_rate=0.10,
                min_samples_for_rollback=5,
            ),
            on_event=events.append,
        )

        self.assertFalse(engine.kill_switch_active)
        for _ in range(4):
            self.assertFalse(engine.record_outcome(ok=True))
        # 5th sample fails -> 20% error rate > 10% threshold -> trips kill-switch
        self.assertTrue(engine.record_outcome(ok=False))
        self.assertTrue(engine.kill_switch_active)

        blocked = engine.evaluate(
            cb.ChargebackFeatures(
                chargeback_id="cb_003",
                tenant_id="tenant-ga-1",
                amount_usd=400.0,
                reason_code="general",
            )
        )
        self.assertFalse(blocked.exposed)
        self.assertEqual(blocked.reason, "kill_switch_active")
        self.assertEqual(engine.get_metrics()["auto_rollbacks"], 1)


if __name__ == "__main__":
    unittest.main()
