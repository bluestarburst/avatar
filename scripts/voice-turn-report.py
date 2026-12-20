"""Score annotated loopback turns from one monotonic recorder, never remote timestamps."""
import argparse
import json
import math
from pathlib import Path


def percentile(data, p):
    if not data:
        return None
    return sorted(data)[math.ceil(len(data) * p / 100) - 1]


def score(rows):
    groups = {}
    seen = set()
    for row in rows:
        route, phase, turn = (row[k] for k in ("route", "phase", "turnId"))
        if not all(isinstance(v, str) and v.strip() for v in (route, turn)) or phase not in ("warm", "cold"):
            raise ValueError("Invalid route, phase or turn ID")
        key = route, turn
        if key in seen:
            raise ValueError("Duplicate turn")
        seen.add(key)
        group = groups.setdefault((route, phase), {"times": [], "failures": 0, "cancelled": 0})
        status = row["status"]
        if status == "cancelled":
            group["cancelled"] += 1
            continue
        if status in ("timeout", "missing", "error", "stale", "duplicate"):
            group["failures"] += 1
            continue
        if status != "played":
            raise ValueError("Unknown turn outcome")
        start, end = row["speechEndSample"], row["firstMeaningfulSample"]
        rate = row["sampleRate"]
        if any(type(x) is not int for x in (start, end, rate)) or not 0 <= start < end or rate <= 0:
            raise ValueError("Invalid loopback sample offsets")
        group["times"].append(1000 * (end - start) / rate)
    results = []
    for (route, phase), group in sorted(groups.items()):
        times = group.pop("times")
        p95 = percentile(times, 95)
        results.append(dict(route=route, phase=phase, **group,
                            attempts=len(times) + group["failures"],
                            successful=len(times), p50Ms=percentile(times, 50), p95Ms=p95))
    warm = {r["route"]: r for r in results if r["phase"] == "warm"}
    passed = bool(warm) and all(r["route"] in warm and r["failures"] == 0 for r in results)
    passed = passed and all(r["successful"] >= 100 and r["p95Ms"] < 2000 for r in warm.values())
    return {"passed": passed, "groups": results}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("annotations", type=Path, help="JSONL, one entry per attempted turn")
    args = parser.parse_args()
    with args.annotations.open(encoding="utf-8-sig") as stream:
        report = score(json.loads(line) for line in stream if line.strip())
    print(json.dumps(report, indent=2))
    raise SystemExit(0 if report["passed"] else 1)
