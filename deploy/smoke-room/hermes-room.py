"""The private guest runs two independent instances of the owners' Hermes runtime."""
import json
import time
from datetime import datetime
from urllib.request import urlopen

from run_agent import AIAgent


def converse(data, observe=None):
    deadline = datetime.fromisoformat(data["cutoff"]).timestamp()
    while time.time() < deadline:
        try:
            with urlopen("http://127.0.0.1:8080/health", timeout=1) as response:
                if response.status == 200:
                    break
        except OSError:
            time.sleep(0.2)
    else:
        return
    agents = []
    for side in ("requester", "recipient"):
        agents.append(AIAgent(
            # Hermes' LM Studio adapter supports an explicit short context on a local
            # chat-completions endpoint. llama.cpp serves that endpoint inside the guest.
            model="room", provider="lmstudio", api_mode="chat_completions",
            base_url="http://127.0.0.1:8080/v1", api_key="local",
            enabled_toolsets=[], max_iterations=2, max_tokens=72,
            skip_context_files=True, skip_memory=True, skip_background_review=True,
            ephemeral_system_prompt=data[side] + "\nSpeak to your peer in one brief sentence per turn.", quiet_mode=True,
        ))
    histories = [[], []]
    message = data["question"]
    for turn in range(6):
        if time.time() >= deadline:
            break
        seat = turn % 2
        if observe is not None:
            observe({"type": "start", "turn": turn})
            agents[seat].stream_delta_callback = lambda text: observe({"type": "text", "turn": turn, "text": text}) if text else None
        result = agents[seat].run_conversation(message, conversation_history=histories[seat])
        reply = result.get("final_response")
        if not result.get("completed") or not isinstance(reply, str) or not reply.strip():
            raise RuntimeError("Incomplete room turn")
        histories[seat].extend([{"role": "user", "content": message}, {"role": "assistant", "content": reply}])
        message = reply
        yield seat, reply


if __name__ == "__main__":
    with open("/dev/vdb", "rb") as context:
        data = json.loads(context.read(8192).rstrip(b"\0"))
    for _ in converse(data):
        pass
