"""Bounded JSON bridge to Hermes' active Holographic memory provider.

This helper is embedded in the Tauri binary and written into the
Assistant-managed Hermes runtime directory. It imports Hermes' own provider
implementation so Assistant never owns Holographic storage or retrieval
algorithms. One request is read from stdin and one JSON result is written to
stdout.
"""

from __future__ import annotations

import json
import math
import re
import sys
from datetime import datetime, timezone
from importlib.metadata import PackageNotFoundError, version
from typing import Any

def _holographic_provider():
    """Load holographic memory through Hermes' plugin loader.

    The provider left Hermes core in 0.22.0. `hermes plugins install holographic`
    puts it in the profile plugin directory; this loader finds it there.
    """
    from plugins.memory import load_memory_provider

    provider = load_memory_provider("holographic")
    if provider is None:
        raise RuntimeError("Install holographic memory with `hermes plugins install holographic`.")
    return provider


MAX_LIMIT = 100
MAX_TEXT = 16 * 1024


def _iso(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    text = value.strip().replace(" ", "T")
    if text.endswith("Z") or "+" in text[10:]:
        return text
    return f"{text}+00:00"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _provider_version() -> str | None:
    try:
        return version("hermes-agent")
    except PackageNotFoundError:
        return None


def _status(health: str = "ready", message: str | None = None) -> dict[str, Any]:
    return {
        "providerId": "hermes.holographic",
        "displayName": "Local memory",
        "version": _provider_version(),
        "namespace": "assistant",
        "health": health,
        "capabilities": {
            "search": True,
            "inspect": True,
            "correct": True,
            "forget": True,
            "pin": False,
            "flush": True,
            "export": False,
            "restore": False,
        },
        "lastSuccessfulSyncAt": _now() if health == "ready" else None,
        "message": message,
        "updatedAt": _now(),
    }


def _confidence(value: Any) -> float | None:
    # Provider trust is a hint; missing or malformed evidence is not confidence.
    if type(value) not in {int, float} or not 0 <= value <= 1 or not math.isfinite(value):
        return None
    return float(value)


class IncompleteMemoryLookup(Exception):
    """The supported listing cannot establish an exact record's absence."""


def _provider_facts(result: dict[str, Any], key: str) -> list[dict[str, Any]]:
    facts = result.get(key)
    if not isinstance(facts, list) or any(not isinstance(fact, dict) for fact in facts):
        raise RuntimeError("Hermes memory provider returned an invalid fact listing.")
    return facts


def _record(fact: dict[str, Any]) -> dict[str, Any]:
    content = str(fact.get("content") or "").strip()[:MAX_TEXT]
    fact_id = int(fact["fact_id"])
    created_at = _iso(fact.get("created_at"))
    return {
        "memoryId": str(fact_id),
        "title": (content.splitlines()[0] if content else f"Memory {fact_id}")[:512],
        "summary": content,
        "pinned": False,
        "superseded": False,
        "confidence": _confidence(fact.get("trust_score")),
        "validFrom": created_at,
        "validThrough": None,
        # The inspected Holographic fact_store interface supplies no qualified
        # source-message provenance. Do not promote arbitrary response fields
        # into user-approved or message-linked evidence.
        "provenance": {
            "sourceMessageIds": [],
            "sourceFromCursor": None,
            "sourceThroughCursor": None,
            "trustClass": "assistant_inference",
            "observedAt": created_at,
        },
    }


def _decode_provider_result(value: str) -> dict[str, Any]:
    parsed = json.loads(value)
    if isinstance(parsed, dict) and "error" in parsed:
        raise RuntimeError("Hermes memory provider rejected the operation.")
    if not isinstance(parsed, dict):
        raise RuntimeError("Hermes memory provider returned an invalid result.")
    return parsed


def _facts_for_request(
    provider: Any,
    request: dict[str, Any],
) -> list[dict[str, Any]]:
    kind = request["kind"]
    limit = min(MAX_LIMIT, max(1, int(request.get("limit", 20))))
    if kind == "search":
        result = _decode_provider_result(
            provider.handle_tool_call(
                "fact_store",
                {"action": "search", "query": str(request["query"])[:512], "limit": limit},
            )
        )
        return _provider_facts(result, "results")[:limit]
    result = _decode_provider_result(
        provider.handle_tool_call("fact_store", {"action": "list", "limit": MAX_LIMIT if kind == "inspect" else limit})
    )
    facts = _provider_facts(result, "facts")[:MAX_LIMIT if kind == "inspect" else limit]
    if kind == "inspect":
        memory_id = int(request["memoryId"])
        facts = [fact for fact in facts if int(fact.get("fact_id", -1)) == memory_id]
        if not facts:
            # No supported ID lookup/offset exists. Never scan private storage,
            # grow the read without a bound, or equate this miss with absence.
            raise IncompleteMemoryLookup()
    return facts[:limit]


def _validate_request(request: dict[str, Any]) -> dict[str, Any]:
    """Validate the existing typed control boundary before opening Hermes memory.

    IDs are provider fact IDs, not arbitrary Python int-coercible values.
    Unsupported effects must not initialize or flush a provider as a side effect.
    """
    fields = {
        "status": {"kind"}, "flush": {"kind"},
        "list": {"kind", "limit"}, "search": {"kind", "query", "limit"},
        "inspect": {"kind", "memoryId"},
        "correct": {"kind", "memoryId", "correction"},
        "forget": {"kind", "memoryId"},
    }
    kind = request.get("kind")
    if not isinstance(kind, str) or kind not in fields:
        raise ValueError("Unsupported memory operation.")
    if set(request) - fields[kind]:
        raise ValueError("Memory request has unsupported fields.")
    normalized = dict(request)
    if kind in {"list", "search"}:
        limit = request.get("limit", 20)
        if type(limit) is not int or not 1 <= limit <= MAX_LIMIT:
            raise ValueError("Memory limit is invalid.")
        normalized["limit"] = limit
    if kind == "search":
        query = request.get("query")
        if not isinstance(query, str) or not query.strip() or len(query.strip().encode("utf-16-le")) // 2 > 512:
            raise ValueError("Memory query is invalid.")
        normalized["query"] = query.strip()
    if kind in {"inspect", "correct", "forget"}:
        memory_id = request.get("memoryId")
        if not isinstance(memory_id, str) or len(memory_id.strip()) > 128 or not re.fullmatch(r"0|[1-9][0-9]*", memory_id.strip()):
            raise ValueError("Memory identifier is invalid.")
        normalized["memoryId"] = memory_id.strip()
    if kind == "correct":
        correction = request.get("correction")
        if not isinstance(correction, str) or len(correction.encode("utf-16-le")) // 2 > MAX_TEXT:
            raise ValueError("Memory correction is invalid.")
    return normalized


def _handle(request: dict[str, Any]) -> dict[str, Any]:
    request = _validate_request(request)
    kind = request["kind"]

    provider = _holographic_provider()
    provider.initialize(session_id="openrtc-avatar-memory-control")
    try:
        if kind == "correct":
            result = _decode_provider_result(
                provider.handle_tool_call(
                    "fact_store",
                    {
                        "action": "update",
                        "fact_id": int(request["memoryId"]),
                        "content": request["correction"],
                    },
                )
            )
            if not result.get("updated"):
                raise ValueError("Memory was not found.")
        elif kind == "forget":
            result = _decode_provider_result(
                provider.handle_tool_call(
                    "fact_store",
                    {"action": "remove", "fact_id": int(request["memoryId"])},
                )
            )
            if not result.get("removed"):
                raise ValueError("Memory was not found.")

        records: list[dict[str, Any]] = []
        if kind in {"list", "search", "inspect"}:
            try:
                records = [_record(fact) for fact in _facts_for_request(provider, request)]
            except IncompleteMemoryLookup:
                return {"status": _status("attention", "The requested memory was not found in the provider's bounded listing; its absence has not been verified."),
                        "records": [], "artifactId": None}
        return {"status": _status(), "records": records, "artifactId": None}
    finally:
        provider.shutdown()


def main() -> None:
    try:
        raw = sys.stdin.read(MAX_TEXT + 1)
        if len(raw) > MAX_TEXT:
            raise ValueError("Memory request is too large.")
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("Memory request must be an object.")
        result = _handle(request)
        sys.stdout.write(json.dumps(result, separators=(",", ":")))
    except Exception:
        # Do not echo provider paths, SQL, raw records, or user content.
        sys.stderr.write(
            json.dumps(
                {
                    "code": "memory_operation_failed",
                    "message": "Memory operation failed.",
                },
                separators=(",", ":"),
            )
        )
        raise SystemExit(1)


if __name__ == "__main__":
    main()
