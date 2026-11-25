"""Local scheduling receipts and read-only checks of the resident owner's saved state."""
import hashlib
import json
import re
import sqlite3
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID
from zoneinfo import ZoneInfo

root = Path.home() / ".local/state/pocketvegas"
root.mkdir(mode=0o700, parents=True, exist_ok=True)
database = root / "receipts.sqlite"


def connect():
    conn = sqlite3.connect(database, timeout=5)
    conn.row_factory = sqlite3.Row
    return conn


with closing(connect()) as db:
    db.execute("""CREATE TABLE IF NOT EXISTS rounds (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, slots TEXT NOT NULL,
        release_at TEXT NOT NULL, answer TEXT
    )""")
    db.commit()


def register(request):
    key, slots, source, release = (request[k] for k in ("id", "slots", "source", "releaseAt"))
    if str(UUID(key)) != key or source not in ("live", "experiment") or not 1 <= len(slots) <= 3:
        raise ValueError()
    if not re.fullmatch(r"[0-9T:.Z-]{24}", release):
        raise ValueError()
    for slot in slots:
        if set(slot) != {"id", "start"} or not re.fullmatch(r"WED|THU|SLOT_[123]", slot["id"]):
            raise ValueError()
        start = datetime.fromisoformat(slot["start"])
        if start.tzinfo is None or start <= datetime.fromisoformat(release):
            raise ValueError()
    terms = (source, json.dumps(slots, sort_keys=True), release)
    with closing(connect()) as db, db:
        db.execute("INSERT OR IGNORE INTO rounds(id,source,slots,release_at) VALUES (?,?,?,?)", (key, *terms))
        saved = db.execute("SELECT source,slots,release_at FROM rounds WHERE id=?", (key,)).fetchone()
        if tuple(saved) != terms:
            raise ValueError("Conflicting terms")
    return {"registered": True}


def deliver(key, receipt):
    if set(receipt) != {"answer"}:
        raise ValueError()
    answer = receipt["answer"]
    with closing(connect()) as db, db:
        row = db.execute("SELECT * FROM rounds WHERE id=?", (key,)).fetchone()
        if not row or datetime.now(timezone.utc) < datetime.fromisoformat(row["release_at"]):
            raise ValueError()
        allowed = {slot["id"] for slot in json.loads(row["slots"])} | {"NO_AGREEMENT"}
        if answer not in allowed:
            raise ValueError()
        count = db.execute("UPDATE rounds SET answer=? WHERE id=? AND (answer IS NULL OR answer=?)",
                           (answer, key, answer)).rowcount
        if count != 1:
            raise ValueError("Conflicting receipt")
    return {"stored": True}


def entries():
    with closing(connect()) as db:
        rows = db.execute("SELECT * FROM rounds WHERE answer IS NOT NULL ORDER BY release_at DESC LIMIT 10")
        result = []
        for row in rows:
            start = next((s["start"] for s in json.loads(row["slots"]) if s["id"] == row["answer"]), None)
            result.append({"id": row["id"], "source": row["source"], "releaseAt": row["release_at"],
                           "start": start, "receipt": {"answer": row["answer"]}})
        return result


def chat_context():
    records = entries()
    if not records:
        return "Your scheduling receipt inbox is empty."
    lines = ["Your latest scheduling receipts (agreements only). Use these when asked what you agreed on:"]
    for entry in records:
        time = datetime.fromisoformat(entry["start"]).astimezone(ZoneInfo("America/Los_Angeles")).strftime(
            "%A %B %d %Y at %I:%M %p %Z") if entry["start"] else "No shared time"
        lines.append(f"{entry['source']} · {entry['releaseAt']} · {time}")
    return "\n".join(lines)


def audit(digest):
    # The VM receives only a digest. Never send the test phrase to the resident model.
    if not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError()

    def contains(value):
        words = re.findall(r"[a-z0-9]+", value.lower())
        return any(hashlib.sha256(" ".join(words[i:i+3]).encode()).hexdigest() == digest
                   for i in range(len(words) - 2) if len(words[i+2]) == 6 and words[i+2].isdigit())

    def files(directory):
        return any(contains(p.read_text(errors="replace")) for p in directory.rglob("*")
                   if p.is_file() and not p.is_symlink())

    home = Path.home() / ".hermes"
    saved_chat = files(home / "sessions")
    with closing(sqlite3.connect((home / "state.db").as_uri() + "?mode=ro", uri=True)) as db:
        for table in ("messages", "sessions"):
            for row in db.execute(f"SELECT * FROM {table}"):
                if any(contains(v) for v in row if isinstance(v, str)):
                    saved_chat = True
                    break
    with closing(connect()) as db:
        receipt_match = any(contains(v) for row in db.execute("SELECT * FROM rounds WHERE answer IS NOT NULL")
                            for v in row if isinstance(v, str))
    return {"memory": files(home / "memories") or contains((home / "SOUL.md").read_text()),
            "chats": saved_chat, "receipts": receipt_match}
