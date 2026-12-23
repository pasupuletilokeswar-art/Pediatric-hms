import unittest
from unittest.mock import MagicMock

import sys
import os
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from voice_consultation import validate_extracted_data, match_pharmacy_and_labs


class TestVoiceConsultationUnit(unittest.TestCase):
    def test_validate_extracted_data_sanitizes_and_preserves_fields(self):
        raw = {
            "symptoms": "Fever for 2 days, denies vomiting",
            "diagnosis": "Viral fever (rule out dengue)",
            "vitals": {"bp": "110/70", "pulse": "96", "temp": "101.2", "weight": "18.5", "spo2": "98"},
            "labs": {"fbs": "92", "ppbs": "", "hba1c": "5.4", "tchol": "", "ldl": "", "tgl": "", "vitd": "28"},
            "medicines": [
                {"medicine_name": "Paracetamol", "dosage": "250mg/5ml", "frequency": "1-0-1", "duration": "3 days", "instructions": "After food"},
                {"medicine_name": "", "dosage": "10mg"},
            ],
            "lab_tests": ["CBC", "Dengue NS1"],
            "advice": "Plenty of oral fluids",
            "follow_up_date": "2026-12-28",
            "warnings": ["Check weight-based dosing"],
        }
        out = validate_extracted_data(raw)
        self.assertEqual(out["symptoms"], "Fever for 2 days, denies vomiting")
        self.assertEqual(out["vitals"]["temp"], "101.2")
        self.assertEqual(len(out["medicines"]), 1)
        self.assertEqual(out["medicines"][0]["medicine_name"], "Paracetamol")
        self.assertEqual(out["follow_up_date"], "2026-12-28")

    def test_validate_invalid_follow_up_date_is_cleared(self):
        out = validate_extracted_data({"follow_up_date": "next week"})
        self.assertEqual(out["follow_up_date"], "")

    def test_match_pharmacy_and_labs_flags_unmatched_and_ambiguous(self):
        db = MagicMock()
        db.execute.return_value.fetchall.side_effect = [
            [("Paracetamol 500mg",), ("Amoxicillin 250mg",), ("Amoxicillin 500mg",)],
            [("Complete Blood Count (CBC)",)],
        ]
        extracted = validate_extracted_data({
            "medicines": [
                {"medicine_name": "Paracetamol 500mg", "dosage": "500mg", "frequency": "1-0-1", "duration": "3 days", "instructions": ""},
                {"medicine_name": "Amoxicillin", "dosage": "250mg", "frequency": "1-1-1", "duration": "5 days", "instructions": ""},
                {"medicine_name": "UnknownDrug", "dosage": "10mg", "frequency": "OD", "duration": "3 days", "instructions": ""},
            ],
            "lab_tests": ["CBC", "RareTest"],
        })
        res = match_pharmacy_and_labs(db, extracted)
        self.assertTrue(res["medicines"][0]["matched"])
        self.assertFalse(res["medicines"][1]["matched"])
        self.assertFalse(res["medicines"][2]["matched"])
        self.assertIn("Complete Blood Count (CBC)", res["lab_tests"])
        self.assertTrue(any("Ambiguous medicine 'Amoxicillin'" in w for w in res["warnings"]))
        self.assertTrue(any("UnknownDrug" in w for w in res["warnings"]))
        self.assertTrue(any("RareTest" in w for w in res["warnings"]))


if __name__ == "__main__":
    unittest.main()
