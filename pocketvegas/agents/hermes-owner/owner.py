"""One resident Hermes scheduling agent, reachable only on its owner's VM socket."""
import inbox
import json
import os
import socketserver
import subprocess
import threading
from http.client import HTTPConnection
from pathlib import Path

from gateway.run import _resolve_gateway_model, _resolve_runtime_agent_kwargs
from hermes_cli.plugins import discover_plugins
from run_agent import AIAgent

home = Path.home() / ".hermes"
def identity():
    return (home / "SOUL.md").read_text().strip()

revision = subprocess.check_output(["git", "-C", home / "hermes-agent", "rev-parse", "HEAD"], text=True).strip()
chat_lock = threading.Lock()
discover_plugins()
agent = AIAgent(model=_resolve_gateway_model(), **_resolve_runtime_agent_kwargs(),
                enabled_toolsets=["pocketvegas_calendar"], max_iterations=8, quiet_mode=True,
                ephemeral_system_prompt=identity(), reasoning_config={"effort": "low"},
                skip_background_review=True, run_budget_seconds=80)


def snapshot(starts):
    connection = HTTPConnection("127.0.0.1", 4322, timeout=28)
    try:
        connection.request("POST", "/room-calendar", json.dumps({"starts": starts}), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError("Calendar unavailable")
        calendar = json.loads(response.read(8193))
    finally:
        connection.close()
    return {"revision": revision, "available": calendar["available"],
            "context": identity() + "\nYour calendar for this request:\n" + calendar["context"]}


class Request(socketserver.StreamRequestHandler):
    def emit(self, value):
        self.wfile.write(json.dumps(value).encode() + b"\n")

    def handle(self):
        try:
            self.connection.settimeout(90)
            request = json.loads(self.rfile.readline(131073))
            if request.get("op") == "snapshot":
                self.emit(snapshot(request["starts"]))
            elif request.get("op") == "register":
                self.emit(inbox.register(request))
            elif request.get("op") == "deliver":
                self.emit(inbox.deliver(request["id"], request["receipt"]))
            elif request == {"op": "inbox"}:
                self.emit({"entries": inbox.entries()})
            elif request.get("op") == "audit":
                self.emit(inbox.audit(request["digest"]))
            elif request == {"op": "health"}:
                self.emit({"ready": True, "pid": os.getpid(), "revision": revision})
            elif request.get("op") == "chat":
                with chat_lock:
                    agent.ephemeral_system_prompt = identity() + "\n" + inbox.chat_context()
                    def progress(kind, name=None, *args, **kwargs):
                        if name in ("check_calendar_availability", "get_calendar_events") and kind in ("tool.started", "tool.start", "tool_start"):
                            self.emit({"type": "calendar"})
                    agent.tool_progress_callback = progress
                    agent.stream_delta_callback = lambda delta: self.emit({"type": "text", "text": delta}) if delta else None
                    try:
                        result = agent.run_conversation(request["prompt"], conversation_history=[])
                        if not result.get("completed") or not result.get("final_response"):
                            raise ValueError("Incomplete turn")
                        self.emit({"type": "result", "exit_code": 0, "text": result["final_response"]})
                    finally:
                        agent.tool_progress_callback = agent.stream_delta_callback = None
        except Exception:
            try:
                self.emit({"error": "Owner request unavailable"})
            except OSError:
                pass


class Server(socketserver.ThreadingUnixStreamServer):
    daemon_threads = True


socket_path = Path(os.environ["XDG_RUNTIME_DIR"]) / "pocketvegas-owner.sock"
socket_path.unlink(missing_ok=True)
with Server(str(socket_path), Request) as server:
    server.serve_forever()
