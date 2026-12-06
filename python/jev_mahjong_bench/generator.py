"""Generate deterministic, reproducible discard benchmark datasets via RiichiEnv self-play."""

from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path
from typing import Any

from riichienv import RiichiEnv

from .importer import (
    ImportErrorWithContext,
    action_dict,
    canonical_json,
    legal_discards,
    mpsz_from_mjai,
    observation_state,
    rule_for_platform,
    sha256_text,
    visible_event,
)


SUPPORTED_RULES = ("tenhou", "majsoul")
SUPPORTED_MODES = ("4p-red-single", "4p-red-east", "4p-red-half")
CALL_PASS_PROBABILITY = 0.8


def derive_situation_tags(state: dict[str, Any]) -> list[str]:
    """Deterministically derive situation tags from an observable MahjongState."""
    seat = state.get("seat")
    discards_map = state.get("discards") if isinstance(state.get("discards"), dict) else {}
    own_discards = discards_map.get(seat, []) if isinstance(seat, str) else []
    turn_count = len(own_discards) if isinstance(own_discards, list) else 0
    if turn_count < 6:
        stage_tag = "stage:early"
    elif turn_count < 12:
        stage_tag = "stage:mid"
    else:
        stage_tag = "stage:late"

    riichi_map = state.get("riichi") if isinstance(state.get("riichi"), dict) else {}
    riichi_tag = "state:riichi-present" if any(bool(v) for v in riichi_map.values()) else "state:no-riichi"

    melds_map = state.get("melds") if isinstance(state.get("melds"), dict) else {}
    own_melds = melds_map.get(seat, []) if isinstance(seat, str) else []
    hand_tag = "state:open-hand" if isinstance(own_melds, list) and len(own_melds) > 0 else "state:closed-hand"

    seat_tag = "seat:dealer" if seat == "E" else "seat:non-dealer"
    return sorted([stage_tag, riichi_tag, hand_tag, seat_tag])


def choose_selfplay_action(legal_actions: list[Any], rng: random.Random) -> Any:
    """Choose a deterministic self-play action that exercises both closed/riichi and open hands."""
    ordered = sorted(legal_actions, key=lambda item: canonical_json(action_dict(item)))
    by_type: dict[str, list[Any]] = {}
    for action in ordered:
        action_type = str(action_dict(action).get("type", ""))
        by_type.setdefault(action_type, []).append(action)

    if "hora" in by_type:
        return by_type["hora"][0]
    if "reach" in by_type:
        return by_type["reach"][0]
    if "none" in by_type and len(ordered) > 1:
        if rng.random() < CALL_PASS_PROBABILITY:
            return by_type["none"][0]
        non_pass = [action for action in ordered if action_dict(action).get("type") != "none"]
        return rng.choice(non_pass)
    return rng.choice(ordered)


def generate_game_samples(
    game_index: int,
    *,
    seed: int,
    rule_name: str,
    mode: str,
    min_legal_actions: int = 2,
) -> list[dict[str, Any]]:
    """Run one deterministic RiichiEnv self-play game and extract validated discard samples."""
    game_seed = seed + game_index
    game_id = f"standard-seed{seed}-{rule_name}-{mode}-game-{game_index}"
    game_hash = sha256_text(rule_name + game_id)
    source = f"riichienv-selfplay/{rule_name}/{mode}/seed-{seed}"

    env = RiichiEnv(game_mode=mode, rule=rule_for_platform(rule_name), seed=game_seed)
    obs = env.reset(seed=game_seed)
    rng = random.Random(game_seed)

    samples: list[dict[str, Any]] = []
    hand_index = -1
    hand_start_log_idx = 0
    start_game_indices: list[int] = []
    prev_log_len = 0

    while not env.done():
        log = list(env.mjai_log)
        for idx in range(prev_log_len, len(log)):
            ev_type = log[idx].get("type")
            if ev_type == "start_game":
                start_game_indices.append(idx)
            elif ev_type == "start_kyoku":
                hand_index += 1
                hand_start_log_idx = idx
        prev_log_len = len(log)

        event_index = len(log)
        actions: dict[int, Any] = {}
        pending_discards: list[tuple[int, Any, dict[str, Any]]] = []
        for pid, observation in sorted(obs.items()):
            seat = int(pid)
            chosen = choose_selfplay_action(list(observation.legal_actions()), rng)
            actions[seat] = chosen
            chosen_dict = action_dict(chosen)
            if chosen_dict.get("type") == "dahai" and isinstance(chosen_dict.get("pai"), str):
                pending_discards.append((seat, observation, chosen_dict))

        for seat, observation, chosen_dict in pending_discards:
            legal = legal_discards(observation)
            if len(legal) < min_legal_actions:
                continue
            observed = mpsz_from_mjai(chosen_dict["pai"])
            if observed not in legal:
                raise ImportErrorWithContext(
                    f"self-play inconsistency at game={game_index} hand={hand_index} event={event_index} seat={seat}: "
                    f"observed action {observed} is not legal"
                )
            history_indices = [*start_game_indices, *range(hand_start_log_idx, event_index)]
            history = [canonical_json(visible_event(log[idx], seat)) for idx in history_indices]
            state = observation_state(observation, seat, history)
            tags = derive_situation_tags(state)
            identity = f"{rule_name}/{game_hash}/{hand_index}/{event_index}/{seat}"
            samples.append(
                {
                    "id": sha256_text(identity),
                    "state": state,
                    "legalActions": legal,
                    "observedAction": observed,
                    "provenance": {
                        "platform": rule_name,
                        "gameIdHash": game_hash,
                        "handIndex": hand_index,
                        "eventIndex": event_index,
                        "seat": seat,
                    },
                    "source": source,
                    "tags": tags,
                }
            )
        obs = env.step(actions)

    return samples


def generate_dataset(
    output_path: str,
    *,
    seed: int = 42,
    games: int = 20,
    rule: str = "tenhou",
    mode: str = "4p-red-east",
    max_samples: int | None = None,
    min_legal_actions: int = 2,
) -> dict[str, Any]:
    if not isinstance(seed, int) or isinstance(seed, bool):
        raise ImportErrorWithContext("seed must be an integer")
    if not isinstance(games, int) or isinstance(games, bool) or games < 1:
        raise ImportErrorWithContext("games must be a positive integer")
    if rule not in SUPPORTED_RULES:
        raise ImportErrorWithContext(f"rule must be one of {', '.join(SUPPORTED_RULES)}")
    if mode not in SUPPORTED_MODES:
        raise ImportErrorWithContext(f"mode must be one of {', '.join(SUPPORTED_MODES)}")
    if not isinstance(min_legal_actions, int) or isinstance(min_legal_actions, bool) or min_legal_actions < 1:
        raise ImportErrorWithContext("min_legal_actions must be a positive integer")
    if max_samples is not None and (not isinstance(max_samples, int) or isinstance(max_samples, bool) or max_samples < 1):
        raise ImportErrorWithContext("max_samples must be a positive integer")

    by_id: dict[str, dict[str, Any]] = {}
    for game_index in range(games):
        for sample in generate_game_samples(
            game_index,
            seed=seed,
            rule_name=rule,
            mode=mode,
            min_legal_actions=min_legal_actions,
        ):
            sample_id = sample["id"]
            previous = by_id.get(sample_id)
            if previous is None:
                by_id[sample_id] = sample
            elif canonical_json(previous) != canonical_json(sample):
                raise ImportErrorWithContext(f"sample id collision with different content: {sample_id}")

    ordered = sorted(
        by_id.values(),
        key=lambda item: (
            item["provenance"]["platform"],
            item["provenance"]["gameIdHash"],
            item["provenance"]["handIndex"],
            item["provenance"]["eventIndex"],
            item["provenance"]["seat"],
        ),
    )

    if not ordered:
        raise ImportErrorWithContext("generated dataset is empty")

    if max_samples is not None and len(ordered) > max_samples:
        subsample_rng = random.Random(seed)
        selected_indices = sorted(subsample_rng.sample(range(len(ordered)), max_samples))
        ordered = [ordered[idx] for idx in selected_indices]

    destination = Path(output_path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("w", encoding="utf-8", newline="\n") as handle:
        for sample in ordered:
            handle.write(canonical_json(sample))
            handle.write("\n")

    tag_counts: dict[str, int] = {}
    for sample in ordered:
        for tag in sample.get("tags", []):
            tag_counts[tag] = tag_counts.get(tag, 0) + 1

    return {
        "samples": len(ordered),
        "games": games,
        "seed": seed,
        "rule": rule,
        "mode": mode,
        "minLegalActions": min_legal_actions,
        "tagCounts": dict(sorted(tag_counts.items())),
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Generate a reproducible fixed-seed discard benchmark dataset from RiichiEnv self-play"
    )
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--games", type=int, default=20)
    parser.add_argument("--rule", default="tenhou", choices=SUPPORTED_RULES)
    parser.add_argument("--mode", default="4p-red-east", choices=SUPPORTED_MODES)
    parser.add_argument("--out", required=True)
    parser.add_argument("--max-samples", type=int, default=None)
    parser.add_argument("--min-legal-actions", type=int, default=2)
    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        args = build_parser().parse_args(argv)
        summary = generate_dataset(
            args.out,
            seed=args.seed,
            games=args.games,
            rule=args.rule,
            mode=args.mode,
            max_samples=args.max_samples,
            min_legal_actions=args.min_legal_actions,
        )
        print(json.dumps(summary, ensure_ascii=False, sort_keys=True))
        return 0
    except ImportErrorWithContext as exc:
        print(str(exc), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
