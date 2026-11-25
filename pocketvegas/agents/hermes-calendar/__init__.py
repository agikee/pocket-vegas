"""Expose the VM owner's Google Calendar to Hermes."""

import json
from datetime import datetime, timezone
from http.client import HTTPConnection, HTTPException


def _utc_timestamp(value: str) -> str:
    timestamp = datetime.fromisoformat(value)
    if timestamp.tzinfo is None:
        raise ValueError("Missing time zone")
    return timestamp.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _calendar_lookup(path: str, args: dict) -> dict:
    connection = HTTPConnection("127.0.0.1", 4322, timeout=22)
    try:
        connection.request("POST", path, json.dumps(args), {"Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status == 200:
            payload = response.read(65_537)
            if len(payload) > 65_536:
                return {"error": "Too many event details for one lookup. Try a shorter time range."}
            result = json.loads(payload)
            if isinstance(result, dict):
                return result
    except (OSError, HTTPException, ValueError):
        pass
    finally:
        connection.close()
    return {}


def check_availability(args: dict, **kwargs) -> str:
    try:
        start = _utc_timestamp(args["start"])
    except (KeyError, TypeError, ValueError, OverflowError):
        return json.dumps({"error": "Use an ISO 8601 start with a time zone or UTC offset."})

    result = _calendar_lookup("/availability", {"start": start})
    if isinstance(result.get("available"), bool):
        return json.dumps({"available": result["available"]})
    return json.dumps({"error": "The live Calendar lookup failed. Availability is unknown."})


def get_events(args: dict, **kwargs) -> str:
    try:
        start, end = _utc_timestamp(args["start"]), _utc_timestamp(args["end"])
    except (KeyError, TypeError, ValueError, OverflowError):
        return json.dumps({"error": "Use ISO 8601 start and end times with UTC offsets."})
    if end <= start:
        return json.dumps({"error": "The end time must be after the start time."})

    result = _calendar_lookup("/events", {"start": start, "end": end})
    if isinstance(result.get("events"), list):
        return json.dumps({"events": result["events"]}, ensure_ascii=False)
    return json.dumps({"error": result.get("error", "The live Calendar event lookup failed.")})


def register(ctx) -> None:
    ctx.register_tool(
        name="check_calendar_availability",
        toolset="pocketvegas_calendar",
        schema={
            "name": "check_calendar_availability",
            "description": "Check the connected owner's live Google Calendar for a 30-minute slot.",
            "parameters": {
                "type": "object",
                "properties": {
                    "start": {
                        "type": "string",
                        "description": "Slot start in ISO 8601 with UTC offset, e.g. 2026-11-25T10:00:00-08:00.",
                    },
                },
                "required": ["start"],
                "additionalProperties": False,
            },
        },
        handler=check_availability,
    )
    ctx.register_tool(
        name="get_calendar_events",
        toolset="pocketvegas_calendar",
        schema={
            "name": "get_calendar_events",
            "description": (
                "Read the connected owner's live Google Calendar events that overlap a time range. "
                "Use this to answer what's scheduled, what an event is called, or why a time is busy. "
                "Results include times, title, description, location, and whether the event is marked busy."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "start": {"type": "string", "description": "Range start in ISO 8601 with a UTC offset."},
                    "end": {"type": "string", "description": "Range end in ISO 8601 with a UTC offset."},
                },
                "required": ["start", "end"],
                "additionalProperties": False,
            },
        },
        handler=get_events,
    )
