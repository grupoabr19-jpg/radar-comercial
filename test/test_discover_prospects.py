import tempfile
import unittest
import zipfile
from pathlib import Path

from scripts.cnae_utils import matches_reference, secondary_cnae_codes, valid_cnae
from scripts.discover_prospects import rows_from_zip


class DiscoverProspectsTests(unittest.TestCase):
    def test_extracts_primary_and_secondary_cnae_codes(self):
        self.assertEqual(valid_cnae("01.11-3/01"), "0111301")
        self.assertEqual(
            secondary_cnae_codes("01.11-3/01, 25.11-0/00"),
            {"0111301", "2511000"},
        )

    def test_matches_reference_name_without_guessing_partial_tokens(self):
        self.assertTrue(matches_reference("Palini Alves Equipamentos Ltda.", "PALINI ALVES"))
        self.assertFalse(matches_reference("Alves Equipamentos Ltda.", "PALINI ALVES"))

    def test_streams_csv_rows_with_stray_nul_bytes(self):
        with tempfile.TemporaryDirectory() as temporary:
            archive_path = Path(temporary) / "Estabelecimentos0.zip"
            with zipfile.ZipFile(archive_path, "w") as archive:
                archive.writestr("K3241.K03200Y0.D61130.ESTABELE", b'123;"EMP\x00RESA";MG\r\n')
            self.assertEqual(list(rows_from_zip(archive_path)), [["123", "EMPRESA", "MG"]])


if __name__ == "__main__":
    unittest.main()
