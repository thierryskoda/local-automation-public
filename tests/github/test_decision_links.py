"""The runner and deck must accept the same content-free decision references."""
import json
from pathlib import Path
import unittest

from connectors.github.runner import handler_decision_url


class DecisionLinksTest(unittest.TestCase):
    def test_shared_reference_cases(self):
        cases = json.loads((Path(__file__).parents[1] / "fixtures" / "decision-links.json").read_text())
        for case in cases:
            with self.subTest(case=case["name"]):
                self.assertEqual(handler_decision_url(json.dumps(case["output"]), case["event"]), case["expected"])
