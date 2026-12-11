import unittest
from scripts.crm_prospect_discovery import priority_for


class CrmProspectDiscoveryTests(unittest.TestCase):
    def test_priority_uses_score_thresholds(self):
        self.assertEqual(priority_for(80), "high")
        self.assertEqual(priority_for(60), "medium")
        self.assertEqual(priority_for(59), "low")


if __name__ == "__main__":
    unittest.main()
