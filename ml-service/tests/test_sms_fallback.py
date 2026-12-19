import unittest

from app.SMS_fallback import SmsFallbackOrchestrator, SmsFallbackPolicy


class FakeClock:
    def __init__(self, start: float = 1_800_000_000.0) -> None:
        self.value = start

    def now(self) -> float:
        return self.value

    def advance(self, seconds: float) -> None:
        self.value += seconds


class SmsFallbackTests(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = FakeClock()
        self.orchestrator = SmsFallbackOrchestrator(self.clock)

    def test_schedules_sms_then_falls_back_in_order(self) -> None:
        attempt = self.orchestrator.start("msg_1", "4242")
        self.assertEqual(attempt.channel, "sms")
        self.assertEqual(attempt.next_action_at, self.clock.now() + 30.0)
        self.assertEqual(self.orchestrator.due_actions(), [])

        self.clock.advance(30.0)
        self.assertEqual([(a.message_id, a.channel, a.attempt) for a in self.orchestrator.due_actions()], [("msg_1", "sms", 1)])

        self.orchestrator.record_failure("msg_1")
        self.clock.advance(30.0)
        self.assertEqual([(a.message_id, a.channel, a.attempt) for a in self.orchestrator.due_actions()], [("msg_1", "voice", 2)])

        attempt = self.orchestrator.record_failure("msg_1")
        self.assertEqual(attempt.channel, "email")
        self.assertEqual(attempt.attempt, 3)
        self.assertEqual(attempt.history, ["sms", "voice", "email"])

        self.assertEqual(self.orchestrator.record_failure("msg_1").status, "exhausted")
        self.assertEqual(self.orchestrator.due_actions(), [])

    def test_delivery_and_expiry_use_only_the_injected_clock(self) -> None:
        self.orchestrator.start("msg_2", "0001")
        delivered = self.orchestrator.mark_delivered("msg_2")
        self.assertEqual(delivered.status, "delivered")
        self.clock.advance(120)
        self.assertEqual(self.orchestrator.due_actions(), [])

        self.orchestrator.start("msg_3", "0002")
        self.clock.advance(301)
        self.assertEqual(self.orchestrator.due_actions(), [])
        self.assertEqual(self.orchestrator.get("msg_3").status, "expired")

    def test_rejects_invalid_inputs_and_policies(self) -> None:
        with self.assertRaises(ValueError):
            self.orchestrator.start("msg_4", "12")
        with self.assertRaises(ValueError):
            self.orchestrator.start("msg_1", "1234")
            self.orchestrator.start("msg_1", "1234")
        with self.assertRaises(ValueError):
            SmsFallbackPolicy(fallback_channels=("voice", "voice"))
        with self.assertRaises(ValueError):
            SmsFallbackPolicy(max_attempts=0)
        with self.assertRaises(KeyError):
            self.orchestrator.mark_delivered("missing")


if __name__ == "__main__":
    unittest.main()
