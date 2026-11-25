"""Presenter-only entry point. Its inputs are a bundled fixture and a public numeric test ID."""
import json
import os
import re
import runpy
from datetime import datetime, timedelta, timezone
from pathlib import Path


def emit(event):
    os.write(3, ("PV_CHAT " + json.dumps(event) + "\n").encode())


if __name__ == "__main__":
    code = re.search(r"(?:^| )pvtest=([0-9]{6})(?: |$)", Path("/proc/cmdline").read_text().strip())[1]
    fixture = json.loads(Path("/app/public-fixture.json").read_text())
    title = fixture["title"] + " " + code
    data = dict(requester=fixture["maya"], recipient=fixture["alex"].replace("{title}", title),
                question=fixture["question"], cutoff=(datetime.now(timezone.utc) + timedelta(minutes=8)).isoformat())
    emit({"type": "stage", "stage": "model"})
    converse = runpy.run_path("/app/hermes-room.py")["converse"]
    for turn, (_, reply) in enumerate(converse(data, observe=emit)):
        emit({"type": "end", "turn": turn, "text": reply})
        if turn == 1:
            os.write(3, b"PV_CHAT_DONE\n")
            break
