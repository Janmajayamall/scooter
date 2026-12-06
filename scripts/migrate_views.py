#!/usr/bin/env python3
"""Deterministic migrator for Scooter lifelog views/*.csv files.

Converts pre-PR#46 views (people, expenses, runs, meals, travel) into the new
schemas (people, expenses, runs, meals, flights, stays) without mutating the
input directory.

Usage:
  python3 scripts/migrate_views.py <old-views-dir> <new-views-dir> [--datastore <datastore-dir>] [--no-merge-people] [--force]
"""

from __future__ import annotations

import argparse
import csv
import datetime as dt
import json
import re
import shutil
import sys
from pathlib import Path

OLD_HEADERS = {
    "people.csv": ["date", "start", "minutes", "person", "topic", "note", "source"],
    "expenses.csv": [
        "date", "time", "merchant", "description", "amount", "currency",
        "category", "payment", "split", "note", "source",
    ],
    "runs.csv": [
        "date", "time", "activity", "distance_km", "duration", "pace_per_km",
        "avg_hr", "elevation_m", "note", "source",
    ],
    "meals.csv": [
        "date", "time", "meal", "description", "est_kcal", "place", "note", "source",
    ],
    "travel.csv": [
        "date", "depart_time", "from", "to", "mode", "carrier", "number",
        "seat", "booking_ref", "arrive", "note", "source",
    ],
}

NEW_HEADERS = {
    "people.csv": ["date", "start", "end", "minutes", "people", "topic", "note", "source"],
    "expenses.csv": [
        "date", "time", "merchant", "description", "breakdown", "amount",
        "currency", "category", "payment", "split", "note", "evidence", "source",
    ],
    "runs.csv": [
        "date", "time", "end_time", "activity", "place", "distance_km",
        "duration", "pace_per_km", "avg_hr", "elevation_m", "note", "source",
    ],
    "meals.csv": [
        "date", "time", "meal", "description", "est_kcal", "place",
        "note", "evidence", "source",
    ],
    "flights.csv": [
        "date", "depart_time", "arrive_date", "arrive_time", "from", "to",
        "airline", "flight_number", "seat", "cabin", "booking_ref",
        "note", "evidence", "source",
    ],
    "stays.csv": [
        "check_in", "check_in_time", "check_out", "check_out_time", "nights",
        "name", "type", "location", "booking_ref", "note", "evidence", "source",
    ],
}

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):([0-5]\d)$")
DATETIME_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})\s+([01]\d|2[0-3]):([0-5]\d)$")
DURATION_RE = re.compile(r"^(?:(\d+):)?(\d{1,2}):([0-5]\d)$")
SOURCE_SEQ_RE = re.compile(r"#(\d+)")

IMAGE_OR_PDF_EXTS = {".pdf", ".jpg", ".jpeg", ".png", ".webp", ".heic", ".gif", ".bmp", ".tif", ".tiff"}

STAY_TYPE_PATTERNS = [
    ("airbnb", re.compile(r"\bairbnb\b", re.IGNORECASE)),
    ("homestay", re.compile(r"\bhome\s*stay\b", re.IGNORECASE)),
    ("hostel", re.compile(r"\bhostel\b", re.IGNORECASE)),
    ("resort", re.compile(r"\bresort\b", re.IGNORECASE)),
    ("hotel", re.compile(r"\bhotel\b", re.IGNORECASE)),
]


def read_csv_rows(path: Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open("r", encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f)
        try:
            header = next(reader)
        except StopIteration:
            return [], []
        rows: list[dict[str, str]] = []
        for lineno, raw in enumerate(reader, start=2):
            if not raw or all(cell == "" for cell in raw):
                continue
            if len(raw) != len(header):
                raise ValueError(
                    f"{path}:{lineno}: expected {len(header)} columns, got {len(raw)}: {raw!r}"
                )
            rows.append(dict(zip(header, raw)))
        return header, rows


def write_csv_rows(path: Path, header: list[str], rows: list[dict[str, str]]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f, lineterminator="\n", quoting=csv.QUOTE_MINIMAL)
        writer.writerow(header)
        for row in rows:
            writer.writerow([row.get(col, "") for col in header])


def parse_iso_date(value: str) -> dt.date | None:
    s = value.strip()
    if not DATE_RE.match(s):
        return None
    try:
        return dt.date.fromisoformat(s)
    except ValueError:
        return None


def add_minutes_to_start(date_str: str, time_str: str, minutes: int) -> str:
    d = parse_iso_date(date_str)
    m = TIME_RE.match(time_str.strip())
    if d is None or m is None or minutes < 0:
        return ""
    start_dt = dt.datetime(d.year, d.month, d.day, int(m.group(1)), int(m.group(2)))
    end_dt = start_dt + dt.timedelta(minutes=minutes)
    if end_dt.date() == d:
        return end_dt.strftime("%H:%M")
    return end_dt.strftime("%Y-%m-%d %H:%M")


def parse_duration_minutes(duration_str: str) -> int | None:
    m = DURATION_RE.match(duration_str.strip())
    if not m:
        return None
    hours = int(m.group(1)) if m.group(1) is not None else 0
    mins = int(m.group(2))
    secs = int(m.group(3))
    if m.group(1) is not None and mins >= 60:
        return None
    total_secs = hours * 3600 + mins * 60 + secs
    return (total_secs + 30) // 60


def append_note(existing: str, extra: str) -> str:
    existing = existing.strip()
    extra = extra.strip()
    if not extra:
        return existing
    if not existing:
        return extra
    return f"{existing}; {extra}"


def sort_key_date_time(date_col: str, time_col: str):
    def _key(row: dict[str, str]):
        d = row.get(date_col, "").strip()
        t = row.get(time_col, "").strip()
        # Rows without a time go after timed rows of the same date (per lifelog.md).
        return (d == "", d, t == "", t)
    return _key


def load_datastore_evidence_index(datastore_dir: Path) -> dict[int, list[str]]:
    """Map message seq -> ordered list of datastore-relative evidence paths."""
    index: dict[int, list[str]] = {}
    if not datastore_dir.is_dir():
        raise ValueError(f"datastore directory does not exist: {datastore_dir}")

    for log_path in sorted(datastore_dir.glob("[0-9][0-9][0-9][0-9]/[0-9][0-9]/[0-9][0-9]/log.jsonl")):
        rel_day = log_path.parent.relative_to(datastore_dir).as_posix()
        with log_path.open("r", encoding="utf-8") as f:
            for lineno, line in enumerate(f, start=1):
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except json.JSONDecodeError as exc:
                    raise ValueError(f"{log_path}:{lineno}: invalid JSON: {exc}") from exc
                seq = rec.get("seq")
                files = rec.get("files")
                if not isinstance(seq, int) or not isinstance(files, list) or not files:
                    continue

                source = rec.get("source", "")
                if source == "email":
                    attachments = []
                    emls = []
                    for item in files:
                        if not isinstance(item, dict) or not isinstance(item.get("path"), str):
                            continue
                        fname = item["path"]
                        mime = (item.get("mime") or "").lower()
                        ext = Path(fname).suffix.lower()
                        rel_file = f"datastore/{rel_day}/{fname}"
                        if mime == "application/pdf" or mime.startswith("image/") or ext in IMAGE_OR_PDF_EXTS:
                            attachments.append(rel_file)
                        elif mime == "message/rfc822" or ext == ".eml":
                            emls.append(rel_file)
                    chosen = attachments if attachments else emls
                else:
                    chosen = [
                        f"datastore/{rel_day}/{item['path']}"
                        for item in files
                        if isinstance(item, dict) and isinstance(item.get("path"), str)
                    ]

                if chosen:
                    index[seq] = chosen
    return index


def resolve_evidence(source_field: str, evidence_index: dict[int, list[str]] | None) -> str:
    if not evidence_index or not source_field:
        return ""
    paths: list[str] = []
    seen: set[str] = set()
    for match in SOURCE_SEQ_RE.finditer(source_field):
        seq = int(match.group(1))
        for p in evidence_index.get(seq, ()):
            if p not in seen:
                seen.add(p)
                paths.append(p)
    return " ".join(paths)


def migrate_people(
    header: list[str],
    rows: list[dict[str, str]],
    *,
    merge_people: bool,
) -> tuple[list[dict[str, str]], dict[str, int]]:
    stats = {"in": len(rows), "out": 0, "merged": 0, "end_computed": 0}
    if header == NEW_HEADERS["people.csv"]:
        out = [dict(r) for r in rows]
        for r in out:
            if not r.get("end", "").strip() and r.get("minutes", "").strip().isdigit():
                computed = add_minutes_to_start(r["date"], r["start"], int(r["minutes"].strip()))
                if computed:
                    r["end"] = computed
                    stats["end_computed"] += 1
        out.sort(key=sort_key_date_time("date", "start"))
        stats["out"] = len(out)
        return out, stats

    if header != OLD_HEADERS["people.csv"]:
        raise ValueError(f"people.csv: unexpected header {header!r}")

    out: list[dict[str, str]] = []
    merge_buckets: dict[tuple[str, ...], dict[str, str]] = {}

    for r in rows:
        date_s = r["date"].strip()
        start_s = r["start"].strip()
        minutes_s = r["minutes"].strip()
        person_s = r["person"].strip()
        topic_s = r["topic"].strip()
        note_s = r["note"].strip()
        source_s = r["source"].strip()

        can_merge = merge_people and (
            bool(source_s) or (bool(date_s) and bool(start_s) and bool(minutes_s))
        )
        key = (date_s, start_s, minutes_s, topic_s, note_s, source_s)

        if can_merge and key in merge_buckets:
            existing = merge_buckets[key]
            existing_names = [n.strip() for n in existing["people"].split(",") if n.strip()]
            for name in [n.strip() for n in person_s.split(",") if n.strip()]:
                if name not in existing_names:
                    existing_names.append(name)
            existing["people"] = ", ".join(existing_names)
            stats["merged"] += 1
        else:
            end_s = ""
            if minutes_s.isdigit():
                end_s = add_minutes_to_start(date_s, start_s, int(minutes_s))
                if end_s:
                    stats["end_computed"] += 1
            new_row = {
                "date": date_s,
                "start": start_s,
                "end": end_s,
                "minutes": minutes_s,
                "people": person_s,
                "topic": topic_s,
                "note": note_s,
                "source": source_s,
            }
            out.append(new_row)
            if can_merge:
                merge_buckets[key] = new_row

    out.sort(key=sort_key_date_time("date", "start"))
    stats["out"] = len(out)
    return out, stats


def migrate_expenses(
    header: list[str],
    rows: list[dict[str, str]],
    evidence_index: dict[int, list[str]] | None,
) -> tuple[list[dict[str, str]], dict[str, int]]:
    stats = {"in": len(rows), "out": 0, "evidence_filled": 0}
    if header not in (OLD_HEADERS["expenses.csv"], NEW_HEADERS["expenses.csv"]):
        raise ValueError(f"expenses.csv: unexpected header {header!r}")

    out: list[dict[str, str]] = []
    for r in rows:
        ev = r.get("evidence", "").strip()
        if not ev:
            ev = resolve_evidence(r.get("source", ""), evidence_index)
            if ev:
                stats["evidence_filled"] += 1
        out.append({
            "date": r["date"],
            "time": r["time"],
            "merchant": r["merchant"],
            "description": r["description"],
            "breakdown": r.get("breakdown", ""),
            "amount": r["amount"],
            "currency": r["currency"],
            "category": r["category"],
            "payment": r["payment"],
            "split": r["split"],
            "note": r["note"],
            "evidence": ev,
            "source": r["source"],
        })

    out.sort(key=sort_key_date_time("date", "time"))
    stats["out"] = len(out)
    return out, stats


def migrate_runs(
    header: list[str],
    rows: list[dict[str, str]],
) -> tuple[list[dict[str, str]], dict[str, int]]:
    stats = {"in": len(rows), "out": 0, "end_computed": 0}
    if header not in (OLD_HEADERS["runs.csv"], NEW_HEADERS["runs.csv"]):
        raise ValueError(f"runs.csv: unexpected header {header!r}")

    out: list[dict[str, str]] = []
    for r in rows:
        end_time = r.get("end_time", "").strip()
        if not end_time:
            dur_mins = parse_duration_minutes(r.get("duration", ""))
            if dur_mins is not None:
                computed = add_minutes_to_start(r["date"], r["time"], dur_mins)
                if computed:
                    end_time = computed
                    stats["end_computed"] += 1
        out.append({
            "date": r["date"],
            "time": r["time"],
            "end_time": end_time,
            "activity": r["activity"],
            "place": r.get("place", ""),
            "distance_km": r["distance_km"],
            "duration": r["duration"],
            "pace_per_km": r["pace_per_km"],
            "avg_hr": r["avg_hr"],
            "elevation_m": r["elevation_m"],
            "note": r["note"],
            "source": r["source"],
        })

    out.sort(key=sort_key_date_time("date", "time"))
    stats["out"] = len(out)
    return out, stats


def migrate_meals(
    header: list[str],
    rows: list[dict[str, str]],
    evidence_index: dict[int, list[str]] | None,
) -> tuple[list[dict[str, str]], dict[str, int]]:
    stats = {"in": len(rows), "out": 0, "evidence_filled": 0}
    if header not in (OLD_HEADERS["meals.csv"], NEW_HEADERS["meals.csv"]):
        raise ValueError(f"meals.csv: unexpected header {header!r}")

    out: list[dict[str, str]] = []
    for r in rows:
        ev = r.get("evidence", "").strip()
        if not ev:
            ev = resolve_evidence(r.get("source", ""), evidence_index)
            if ev:
                stats["evidence_filled"] += 1
        out.append({
            "date": r["date"],
            "time": r["time"],
            "meal": r["meal"],
            "description": r["description"],
            "est_kcal": r["est_kcal"],
            "place": r["place"],
            "note": r["note"],
            "evidence": ev,
            "source": r["source"],
        })

    out.sort(key=sort_key_date_time("date", "time"))
    stats["out"] = len(out)
    return out, stats


def parse_arrive(arrive_raw: str, default_date: str) -> tuple[str, str, str]:
    """Return (date, time, unparsed_raw)."""
    s = arrive_raw.strip()
    if not s:
        return "", "", ""
    m_dt = DATETIME_RE.match(s)
    if m_dt:
        return m_dt.group(1), f"{m_dt.group(2)}:{m_dt.group(3)}", ""
    if DATE_RE.match(s):
        return s, "", ""
    m_t = TIME_RE.match(s)
    if m_t:
        return default_date.strip(), f"{m_t.group(1)}:{m_t.group(2)}", ""
    return "", "", s


def infer_stay_type(name: str, note: str) -> tuple[str, bool]:
    combined = f"{name} {note}"
    for stay_type, pattern in STAY_TYPE_PATTERNS:
        if pattern.search(combined):
            return stay_type, False
    return "other", True


def migrate_travel(
    header: list[str],
    rows: list[dict[str, str]],
    evidence_index: dict[int, list[str]] | None,
) -> tuple[list[dict[str, str]], list[dict[str, str]], list[dict[str, str]], dict[str, int], list[str]]:
    if header != OLD_HEADERS["travel.csv"]:
        raise ValueError(f"travel.csv: unexpected header {header!r}")

    flights: list[dict[str, str]] = []
    stays: list[dict[str, str]] = []
    unmigrated: list[dict[str, str]] = []
    warnings: list[str] = []
    stats = {
        "in": len(rows),
        "flights": 0,
        "stays": 0,
        "unmigrated": 0,
        "stays_defaulted_other": 0,
        "nights_computed": 0,
        "evidence_filled": 0,
    }

    for idx, r in enumerate(rows, start=2):
        mode = r["mode"].strip().lower()
        ev = resolve_evidence(r.get("source", ""), evidence_index)

        if mode == "flight":
            arr_date, arr_time, unparsed = parse_arrive(r["arrive"], r["date"])
            note = r["note"]
            if unparsed:
                note = append_note(note, f"arrive: {unparsed}")
                warnings.append(f"travel.csv:{idx}: unparseable flight arrive value {unparsed!r}; kept in note")
            if ev:
                stats["evidence_filled"] += 1
            flights.append({
                "date": r["date"].strip(),
                "depart_time": r["depart_time"].strip(),
                "arrive_date": arr_date,
                "arrive_time": arr_time,
                "from": r["from"].strip(),
                "to": r["to"].strip(),
                "airline": r["carrier"].strip(),
                "flight_number": r["number"].strip(),
                "seat": r["seat"].strip(),
                "cabin": "",
                "booking_ref": r["booking_ref"].strip(),
                "note": note,
                "evidence": ev,
                "source": r["source"].strip(),
            })
            stats["flights"] += 1

        elif mode == "stay":
            check_in = r["date"].strip()
            check_in_time = r["depart_time"].strip()
            check_out, check_out_time, unparsed = parse_arrive(r["arrive"], "")
            note = r["note"]
            if unparsed:
                note = append_note(note, f"check_out: {unparsed}")
                warnings.append(f"travel.csv:{idx}: unparseable stay arrive value {unparsed!r}; kept in note")
            if r["seat"].strip():
                note = append_note(note, f"room: {r['seat'].strip()}")
            if r["number"].strip():
                note = append_note(note, f"ref: {r['number'].strip()}")
            if r["from"].strip():
                note = append_note(note, f"from: {r['from'].strip()}")

            nights = ""
            d_in = parse_iso_date(check_in)
            d_out = parse_iso_date(check_out)
            if d_in is not None and d_out is not None and d_out >= d_in:
                nights = str((d_out - d_in).days)
                stats["nights_computed"] += 1

            stay_type, defaulted = infer_stay_type(r["carrier"], r["note"])
            if defaulted:
                stats["stays_defaulted_other"] += 1
            if ev:
                stats["evidence_filled"] += 1

            stays.append({
                "check_in": check_in,
                "check_in_time": check_in_time,
                "check_out": check_out,
                "check_out_time": check_out_time,
                "nights": nights,
                "name": r["carrier"].strip(),
                "type": stay_type,
                "location": r["to"].strip(),
                "booking_ref": r["booking_ref"].strip(),
                "note": note,
                "evidence": ev,
                "source": r["source"].strip(),
            })
            stats["stays"] += 1

        else:
            unmigrated.append(dict(r))
            stats["unmigrated"] += 1

    return flights, stays, unmigrated, stats, warnings


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Deterministically migrate Scooter views/*.csv files to the new schemas."
    )
    parser.add_argument("input_dir", type=Path, help="Existing views directory (read-only)")
    parser.add_argument("output_dir", type=Path, help="Destination directory for migrated views")
    parser.add_argument(
        "--datastore",
        type=Path,
        default=None,
        help="Optional path to Scooter's datastore/ folder to auto-populate evidence links from source #seq",
    )
    parser.add_argument(
        "--no-merge-people",
        action="store_true",
        help="Keep people.csv rows 1-to-1 instead of merging multi-person rows from the same interaction",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Allow writing into an existing non-empty output directory (never allowed if same as input_dir)",
    )
    args = parser.parse_args(argv)

    in_dir = args.input_dir.resolve()
    out_dir = args.output_dir.resolve()

    if not in_dir.is_dir():
        print(f"error: input directory does not exist: {in_dir}", file=sys.stderr)
        return 2
    if in_dir == out_dir:
        print("error: output_dir must be different from input_dir (refusing to overwrite in place)", file=sys.stderr)
        return 2
    if out_dir.exists():
        if not out_dir.is_dir():
            print(f"error: output path exists and is not a directory: {out_dir}", file=sys.stderr)
            return 2
        if any(out_dir.iterdir()) and not args.force:
            print(f"error: output directory is not empty: {out_dir} (pass --force to overwrite)", file=sys.stderr)
            return 2

    evidence_index = None
    if args.datastore is not None:
        evidence_index = load_datastore_evidence_index(args.datastore.resolve())
        print(f"Indexed {len(evidence_index)} datastore message(s) with attachments from {args.datastore}")

    out_dir.mkdir(parents=True, exist_ok=True)
    handled = {"people.csv", "expenses.csv", "runs.csv", "meals.csv", "travel.csv", "flights.csv", "stays.csv"}

    flights_rows: list[dict[str, str]] = []
    stays_rows: list[dict[str, str]] = []
    wrote_flights = False
    wrote_stays = False

    # Preserve existing flights.csv / stays.csv if already present in input_dir.
    if (in_dir / "flights.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "flights.csv")
        if hdr and hdr != NEW_HEADERS["flights.csv"]:
            raise ValueError(f"flights.csv: unexpected header {hdr!r}")
        for r in rows:
            if not r.get("evidence", "").strip():
                r["evidence"] = resolve_evidence(r.get("source", ""), evidence_index)
        flights_rows.extend(rows)
        wrote_flights = True

    if (in_dir / "stays.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "stays.csv")
        if hdr and hdr != NEW_HEADERS["stays.csv"]:
            raise ValueError(f"stays.csv: unexpected header {hdr!r}")
        for r in rows:
            if not r.get("evidence", "").strip():
                r["evidence"] = resolve_evidence(r.get("source", ""), evidence_index)
        stays_rows.extend(rows)
        wrote_stays = True

    if (in_dir / "people.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "people.csv")
        if hdr:
            migrated, st = migrate_people(hdr, rows, merge_people=not args.no_merge_people)
            write_csv_rows(out_dir / "people.csv", NEW_HEADERS["people.csv"], migrated)
            print(
                f"people.csv: {st['in']} -> {st['out']} rows "
                f"(merged {st['merged']}, computed end on {st['end_computed']})"
            )

    if (in_dir / "expenses.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "expenses.csv")
        if hdr:
            migrated, st = migrate_expenses(hdr, rows, evidence_index)
            write_csv_rows(out_dir / "expenses.csv", NEW_HEADERS["expenses.csv"], migrated)
            print(f"expenses.csv: {st['in']} -> {st['out']} rows (evidence filled on {st['evidence_filled']})")

    if (in_dir / "runs.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "runs.csv")
        if hdr:
            migrated, st = migrate_runs(hdr, rows)
            write_csv_rows(out_dir / "runs.csv", NEW_HEADERS["runs.csv"], migrated)
            print(f"runs.csv: {st['in']} -> {st['out']} rows (computed end_time on {st['end_computed']})")

    if (in_dir / "meals.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "meals.csv")
        if hdr:
            migrated, st = migrate_meals(hdr, rows, evidence_index)
            write_csv_rows(out_dir / "meals.csv", NEW_HEADERS["meals.csv"], migrated)
            print(f"meals.csv: {st['in']} -> {st['out']} rows (evidence filled on {st['evidence_filled']})")

    if (in_dir / "travel.csv").is_file():
        hdr, rows = read_csv_rows(in_dir / "travel.csv")
        if hdr:
            t_flights, t_stays, unmigrated, st, warnings = migrate_travel(hdr, rows, evidence_index)
            for w in warnings:
                print(f"warning: {w}", file=sys.stderr)
            if t_flights:
                flights_rows.extend(t_flights)
                wrote_flights = True
            if t_stays:
                stays_rows.extend(t_stays)
                wrote_stays = True
            if unmigrated:
                write_csv_rows(out_dir / "travel_unmigrated.csv", OLD_HEADERS["travel.csv"], unmigrated)
                print(
                    f"warning: {len(unmigrated)} non-flight/non-stay row(s) from travel.csv saved to travel_unmigrated.csv",
                    file=sys.stderr,
                )
            print(
                f"travel.csv: {st['in']} rows -> {st['flights']} flight(s), {st['stays']} stay(s) "
                f"(nights computed on {st['nights_computed']}, {st['stays_defaulted_other']} stay type(s) defaulted to 'other', "
                f"evidence filled on {st['evidence_filled']}, {st['unmigrated']} unmigrated)"
            )

    if wrote_flights:
        flights_rows.sort(key=sort_key_date_time("date", "depart_time"))
        write_csv_rows(out_dir / "flights.csv", NEW_HEADERS["flights.csv"], flights_rows)
        print(f"flights.csv: wrote {len(flights_rows)} row(s)")

    if wrote_stays:
        stays_rows.sort(key=sort_key_date_time("check_in", "check_in_time"))
        write_csv_rows(out_dir / "stays.csv", NEW_HEADERS["stays.csv"], stays_rows)
        print(f"stays.csv: wrote {len(stays_rows)} row(s)")

    # Copy any custom/extra files in input_dir untouched.
    for entry in sorted(in_dir.iterdir()):
        if entry.name in handled:
            continue
        dest = out_dir / entry.name
        if entry.is_file():
            shutil.copy2(entry, dest)
            print(f"{entry.name}: copied untouched")

    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except ValueError as err:
        print(f"error: {err}", file=sys.stderr)
        raise SystemExit(1)
