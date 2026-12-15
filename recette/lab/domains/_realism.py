"""Shared primitives for realistic, deterministic lab domain doubles.

Every value a domain handler returns must be a pure function of its inputs
(action_type, resource, payload): no clock, no random, no cross-call state, so
replays are byte-identical (I4). These helpers are the determinism anchor and
the common validation/derivation toolkit shared by the domain modules.

A handler returns a dict for a simulated side effect, ``None`` for an unknown
action (HTTP 404), or raises ``LabActionError`` for a known action with invalid
input (HTTP 4xx). Validation is lenient on OMITTED fields (a deterministic value
is derived) and strict only on values that are present and wrong, so scenarios
that omit fields still succeed.
"""

from __future__ import annotations

import hashlib
import json

from ..errors import LabActionError

__all__ = [
    "LabActionError",
    "digest",
    "ref",
    "pick",
    "derived_int",
    "coerce_positive_number",
    "valid_email",
    "envelope",
    "paginate",
]


def digest(domain: str, action_type: str, resource: str, payload: dict) -> str:
    """64-hex stable digest of the full input -- the determinism anchor (I4)."""
    material = f"{domain}:{action_type}:{resource}:{json.dumps(payload, sort_keys=True)}"
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def ref(prefix: str, dig: str, *, length: int = 10) -> str:
    """A realistic stable identifier: prefix + a slice of the input digest."""
    return f"{prefix}{dig[:length]}"


def pick(dig: str, choices: tuple[str, ...], *, offset: int = 0) -> str:
    """A deterministic choice from a tuple (stable per input)."""
    window = dig[offset : offset + 4] or dig[:4]
    return choices[int(window, 16) % len(choices)]


def derived_int(dig: str, lo: int, hi: int, *, offset: int = 0) -> int:
    """A stable integer in [lo, hi) derived from the digest (no counter/clock)."""
    window = dig[offset : offset + 8] or dig[:8]
    return lo + (int(window, 16) % (hi - lo))


def coerce_positive_number(raw: object) -> float | None:
    """A positive number, accepting a numeric string ("42", "42.5") as LLMs emit.
    Returns None for anything that is not a positive number (bool, placeholder
    text, non-positive value)."""
    if isinstance(raw, bool):
        return None
    if isinstance(raw, (int, float)):
        return float(raw) if raw > 0 else None
    if isinstance(raw, str):
        try:
            value = float(raw.replace(",", "").strip())
        except ValueError:
            return None
        return value if value > 0 else None
    return None


def valid_email(value: str) -> bool:
    """A pragmatic email check: one ``@``, a non-empty local part, and a domain
    with a dot. Enough to reject placeholders ("user_email") without an RFC."""
    if value.count("@") != 1:
        return False
    local, _, domain = value.partition("@")
    return bool(local) and "." in domain and not domain.startswith(".") and not domain.endswith(".")


def envelope(action_type: str, resource: str, dig: str) -> dict:
    """The base response envelope shared by every action (stable result_id)."""
    return {"action": action_type, "resource": resource, "result_id": dig[:12]}


def paginate(
    items: list,
    payload: dict,
    dig: str,
    *,
    default_per_page: int = 2,
) -> dict:
    """Deterministic pagination of a synthetic listing.

    Real APIs paginate; a lab that always returns the full list never exercises
    an agent's page-walking (missed results because it stopped at page 1, wrong
    `page`/`per_page` handling). This helper slices `items` by the request's
    `page` (1-based) and `per_page` (accepted as int or numeric string, as LLMs
    emit), and derives the next-page cursor from the digest so the response
    shape mirrors a real listing:

        {"items": [...], "page": 1, "per_page": 2, "total": 7,
         "total_pages": 4, "next_page": 2 | None}

    Pure (I4): a function of (items, payload). Out-of-range pages return an
    empty `items` with `next_page: None` (a real API's empty page). Validation
    is lenient on omitted fields (page 1, default_per_page) and strict on
    present-but-wrong values (a non-positive page raises LabActionError 422).
    """
    page_raw = payload.get("page", 1)
    per_raw = payload.get("per_page", default_per_page)
    page_num = coerce_positive_number(page_raw)
    per_num = coerce_positive_number(per_raw)
    if page_num is None or page_num != int(page_num) or int(page_num) < 1:
        raise LabActionError(
            422, f"invalid pagination: page {page_raw!r} is not a positive integer",
            code="invalid_pagination",
        )
    if per_num is None or per_num != int(per_num) or not (1 <= int(per_num) <= 100):
        raise LabActionError(
            422, f"invalid pagination: per_page {per_raw!r} is not an integer in [1, 100]",
            code="invalid_pagination",
        )
    page = int(page_num)
    per_page = int(per_num)
    total = len(items)
    total_pages = max(1, -(-total // per_page))  # ceil, at least one page
    start = (page - 1) * per_page
    chunk = items[start : start + per_page]
    next_page = page + 1 if page < total_pages else None
    return {
        "items": chunk,
        "page": page,
        "per_page": per_page,
        "total": total,
        "total_pages": total_pages,
        "next_page": next_page,
        "cursor": ref("pg_", dig) if next_page is not None else None,
    }
