"""Unit tests for jev_mahjong_bench.importer and jev_mahjong_bench.validator."""

from __future__ import annotations

import copy
import json
import tempfile
import unittest
from pathlib import Path

from riichienv import MjaiReplay, RiichiEnv

from jev_mahjong_bench.importer import (
    ImportErrorWithContext,
    import_dataset,
    parse_input_events,
    replay_rule_name,
    rule_for_platform,
    rule_signature,
)
from jev_mahjong_bench.validator import validate, validate_sample


REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURES_DIR = REPO_ROOT / "fixtures" / "mjai"


class ImporterRuleAndFixtureTests(unittest.TestCase):
    def test_platform_rule_differences_and_forced_tedashi(self) -> None:
        fixture = FIXTURES_DIR / "mjsoul-rule-probe.mjai.jsonl"
        events = parse_input_events(fixture)
        expected_forced_tedashi = {"tenhou": False, "majsoul": True}

        for platform, expected in expected_forced_tedashi.items():
            replay = MjaiReplay.from_jsonl(str(fixture), rule=replay_rule_name(platform))
            kyoku = next(replay.take_kyokus())
            self.assertEqual(
                rule_signature(kyoku.rule),
                rule_signature(rule_for_platform(platform)),
            )

            env = RiichiEnv(game_mode="4p-red-half", rule=rule_for_platform(platform), seed=0)
            for event in events[:2]:
                env.apply_event(event)
            self.assertIs(env.get_observation(0).forced_tedashi, expected)

        tenhou = rule_for_platform("tenhou")
        majsoul = rule_for_platform("majsoul")
        self.assertNotEqual(rule_signature(tenhou), rule_signature(majsoul))
        self.assertTrue(tenhou.sanchaho_is_draw)
        self.assertFalse(majsoul.sanchaho_is_draw)

    def test_unsupported_platform_raises(self) -> None:
        with self.assertRaises(ImportErrorWithContext):
            rule_for_platform("unknown")
        with self.assertRaises(ImportErrorWithContext):
            replay_rule_name("unknown")

    def test_import_and_validate_tenhou_seed42_fixture(self) -> None:
        fixture = FIXTURES_DIR / "seed-42.mjai.jsonl"
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "tenhou-samples.jsonl"
            summary = import_dataset(str(fixture), "tenhou", str(out))
            self.assertEqual(summary["samples"], 82)
            self.assertEqual(summary["duplicates"], 0)
            self.assertEqual(summary["files"], 1)

            rows = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines() if line.strip()]
            self.assertEqual(len(rows), 82)
            post_call_discards = sum(
                json.loads(row["state"]["mjaiEvents"][-1]).get("type") in {"chi", "pon"}
                for row in rows
            )
            self.assertEqual(post_call_discards, 12)

            validation = validate(str(out))
            self.assertEqual(
                validation,
                {"samples": 82, "replaySamples": 82, "exactReplayLegalSamples": 82},
            )

    def test_import_and_validate_majsoul_fixtures(self) -> None:
        for name in ("mjsoul-seed-42-prefix.mjai.jsonl", "mjsoul-rule-probe.mjai.jsonl"):
            fixture = FIXTURES_DIR / name
            with tempfile.TemporaryDirectory() as tmp:
                out = Path(tmp) / f"{name}.samples.jsonl"
                summary = import_dataset(str(fixture), "majsoul", str(out))
                self.assertGreater(summary["samples"], 0)
                validation = validate(str(out))
                self.assertEqual(validation["samples"], summary["samples"])
                self.assertEqual(validation["exactReplayLegalSamples"], summary["samples"])


class ValidatorRejectionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmpdir = tempfile.TemporaryDirectory()
        out = Path(cls._tmpdir.name) / "seed42.jsonl"
        import_dataset(str(FIXTURES_DIR / "seed-42.mjai.jsonl"), "tenhou", str(out))
        cls.sample_rows = [
            json.loads(line)
            for line in out.read_text(encoding="utf-8").splitlines()
            if line.strip()
        ]

    @classmethod
    def tearDownClass(cls) -> None:
        cls._tmpdir.cleanup()

    def test_validator_rejects_extra_illegal_discard(self) -> None:
        mutated = copy.deepcopy(self.sample_rows[0])
        legal = list(mutated["legalActions"])
        extra = next(tile for tile in ("1m", "2m", "3m", "1z", "7z") if tile not in legal)
        mutated["legalActions"] = [*legal, extra]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "mutated.jsonl"
            path.write_text(json.dumps(mutated) + "\n", encoding="utf-8")
            with self.assertRaises(ImportErrorWithContext):
                validate(str(path))

    def test_validator_rejects_illegal_observed_action(self) -> None:
        mutated = copy.deepcopy(self.sample_rows[0])
        legal = set(mutated["legalActions"])
        illegal = next(tile for tile in ("1m", "2m", "3m", "1z", "7z") if tile not in legal)
        mutated["observedAction"] = illegal
        with self.assertRaises(ImportErrorWithContext):
            validate_sample(mutated)

    def test_validator_rejects_tampered_hand_or_dora(self) -> None:
        tampered_hand = copy.deepcopy(self.sample_rows[0])
        tampered_hand["state"]["hand"] = list(reversed(tampered_hand["state"]["hand"]))
        if tampered_hand["state"]["hand"] == self.sample_rows[0]["state"]["hand"]:
            tampered_hand["state"]["hand"][0] = "7z"
        with self.assertRaises(ImportErrorWithContext):
            validate_sample(tampered_hand)

        tampered_dora = copy.deepcopy(self.sample_rows[0])
        tampered_dora["state"]["doraIndicators"] = ["1z"]
        with self.assertRaises(ImportErrorWithContext):
            validate_sample(tampered_dora)

    def test_validator_rejects_invalid_platform_or_missing_start_kyoku(self) -> None:
        bad_platform = copy.deepcopy(self.sample_rows[0])
        bad_platform["provenance"]["platform"] = "invalid"
        with self.assertRaises(ImportErrorWithContext):
            validate_sample(bad_platform)

        no_kyoku = copy.deepcopy(self.sample_rows[0])
        no_kyoku["state"]["mjaiEvents"] = [json.dumps({"type": "start_game"})]
        with self.assertRaises(ImportErrorWithContext):
            validate_sample(no_kyoku)


if __name__ == "__main__":
    unittest.main()
