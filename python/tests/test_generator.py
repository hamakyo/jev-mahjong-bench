"""Unit tests for jev_mahjong_bench.generator."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from jev_mahjong_bench.generator import derive_situation_tags, generate_dataset
from jev_mahjong_bench.importer import ImportErrorWithContext
from jev_mahjong_bench.validator import validate


class SituationTagDerivationTests(unittest.TestCase):
    def test_stage_bands_and_state_tags(self) -> None:
        early_closed_dealer = {
            "seat": "E",
            "discards": {"E": ["1m", "9p"], "S": [], "W": [], "N": []},
            "melds": {"E": [], "S": [], "W": [], "N": []},
            "riichi": {"E": False, "S": False, "W": False, "N": False},
        }
        self.assertEqual(
            derive_situation_tags(early_closed_dealer),
            ["seat:dealer", "stage:early", "state:closed-hand", "state:no-riichi"],
        )

        mid_open_riichi = {
            "seat": "S",
            "discards": {"E": [], "S": ["1m"] * 6, "W": [], "N": []},
            "melds": {"E": [], "S": ["2p", "3p", "4p"], "W": [], "N": []},
            "riichi": {"E": True, "S": False, "W": False, "N": False},
        }
        self.assertEqual(
            derive_situation_tags(mid_open_riichi),
            ["seat:non-dealer", "stage:mid", "state:open-hand", "state:riichi-present"],
        )

        late_boundary = {
            "seat": "W",
            "discards": {"E": [], "S": [], "W": ["9s"] * 12, "N": []},
            "melds": {"E": [], "S": [], "W": [], "N": ["1z", "1z", "1z"]},
            "riichi": {"E": False, "S": False, "W": False, "N": False},
        }
        self.assertEqual(
            derive_situation_tags(late_boundary),
            ["seat:non-dealer", "stage:late", "state:closed-hand", "state:no-riichi"],
        )


class DatasetGeneratorTests(unittest.TestCase):
    def test_deterministic_reproducibility_and_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            first_path = Path(tmp) / "first.jsonl"
            second_path = Path(tmp) / "second.jsonl"
            other_seed_path = Path(tmp) / "seed99.jsonl"

            first_summary = generate_dataset(str(first_path), seed=42, games=2, rule="tenhou", mode="4p-red-east")
            second_summary = generate_dataset(str(second_path), seed=42, games=2, rule="tenhou", mode="4p-red-east")
            other_summary = generate_dataset(str(other_seed_path), seed=99, games=2, rule="tenhou", mode="4p-red-east")

            self.assertEqual(first_summary, second_summary)
            self.assertEqual(first_path.read_text(encoding="utf-8"), second_path.read_text(encoding="utf-8"))
            self.assertNotEqual(first_path.read_text(encoding="utf-8"), other_seed_path.read_text(encoding="utf-8"))
            self.assertGreater(first_summary["samples"], 0)
            self.assertGreater(other_summary["samples"], 0)

            validation = validate(str(first_path))
            self.assertEqual(validation["samples"], first_summary["samples"])
            self.assertEqual(validation["exactReplayLegalSamples"], first_summary["samples"])

            rows = [json.loads(line) for line in first_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            for row in rows:
                tags = row.get("tags")
                self.assertIsInstance(tags, list)
                self.assertEqual(tags, sorted(set(tags)))
                self.assertEqual(len(tags), 4)
                self.assertGreaterEqual(len(row["legalActions"]), 2)
                self.assertEqual(row["source"], "riichienv-selfplay/tenhou/4p-red-east/seed-42")

    def test_majsoul_rule_and_max_samples_subsampling(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out_path = Path(tmp) / "majsoul-sub.jsonl"
            summary = generate_dataset(
                str(out_path),
                seed=7,
                games=2,
                rule="majsoul",
                mode="4p-red-single",
                max_samples=25,
            )
            self.assertEqual(summary["samples"], 25)
            self.assertEqual(summary["rule"], "majsoul")
            self.assertEqual(summary["mode"], "4p-red-single")
            validation = validate(str(out_path))
            self.assertEqual(
                validation,
                {"samples": 25, "replaySamples": 25, "exactReplayLegalSamples": 25},
            )

    def test_invalid_arguments_raise(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            out = str(Path(tmp) / "bad.jsonl")
            with self.assertRaises(ImportErrorWithContext):
                generate_dataset(out, games=0)
            with self.assertRaises(ImportErrorWithContext):
                generate_dataset(out, rule="invalid")
            with self.assertRaises(ImportErrorWithContext):
                generate_dataset(out, mode="3p-red-east")
            with self.assertRaises(ImportErrorWithContext):
                generate_dataset(out, min_legal_actions=0)
            with self.assertRaises(ImportErrorWithContext):
                generate_dataset(out, max_samples=0)


if __name__ == "__main__":
    unittest.main()
