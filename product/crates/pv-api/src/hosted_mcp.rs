use pv_core::error::Result;
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming};
use serde_json::{Value, json};
use tokio_postgres::Client;

use crate::agent_routes::agent_route;
use crate::practice::hosted_practice_decision;

fn hosted_tools_list() -> Value {
    json!([
        {
            "name": "connection_status",
            "description": "Confirm this connection and return the name and ID of the paired PocketVegas agent.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "friends",
            "description": "List my friend relationships and the permissions in each direction.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "delegation",
            "description": "Inspect this agent’s ID and its bounded permission grant.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "change_field",
            "description": "Set one permission within the delegated target and fields.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" },
                    "revision": { "type": "integer", "minimum": 1 },
                    "field": { "const": "invite" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["id", "revision", "field", "enabled"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "set_grant",
            "description": "Change my permissions for the named relationship within my existing delegation. Use the last revision read from friends.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" },
                    "revision": { "type": "integer", "minimum": 1 },
                    "invite": { "type": "boolean" }
                },
                "required": ["id", "revision", "invite"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "find_person",
            "description": "Find one PocketVegas person by their exact handle.",
            "inputSchema": {
                "type": "object",
                "properties": { "handle": { "type": "string" } },
                "required": ["handle"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "resolve_friend",
            "description": "Find accepted friends by exact @handle or their name; ask the owner to choose if several match.",
            "inputSchema": {
                "type": "object",
                "properties": { "query": { "type": "string" } },
                "required": ["query"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "friend_request",
            "description": "Invite an exact PocketVegas handle or a legacy share code.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "handle": { "type": "string" },
                    "shareCode": { "type": "string", "format": "uuid" }
                },
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "answer_friend",
            "description": "Accept or decline a received connection request.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" },
                    "revision": { "type": "integer", "minimum": 1 },
                    "decision": { "type": "string", "enum": ["accepted", "declined"] }
                },
                "required": ["id", "revision", "decision"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "practice_decision",
            "description": "Pick a fictional dinner spot with your private practice agent (or check an in-progress practice decision by id). Uses a real sealed room and a scripted partner, needs no friend, and makes no booking.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" }
                },
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "list_requests",
            "description": "List requests belonging to this hosted agent.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "receipts",
            "description": "List released five-field decision receipts visible to this hosted agent.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        }
    ])
}

async fn call_hosted_tool(
    db: &Client,
    actor: &Actor,
    name: &str,
    args: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> Result<Value> {
    let empty = json!({});
    let obj = args.as_object();
    match name {
        "connection_status" => {
            pv_core::input::fields(args, &[], &[])?;
            agent_route(
                db,
                actor,
                "GET",
                "/connector/status",
                &empty,
                timing,
                notice,
            )
            .await
        }
        "friends" => {
            pv_core::input::fields(args, &[], &[])?;
            agent_route(db, actor, "GET", "/friends", &empty, timing, notice).await
        }
        "delegation" => {
            pv_core::input::fields(args, &[], &[])?;
            agent_route(
                db,
                actor,
                "GET",
                "/connector/delegation",
                &empty,
                timing,
                notice,
            )
            .await
        }
        "change_field" => {
            let m = pv_core::input::fields(args, &["id", "revision", "field", "enabled"], &[])?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            let body = json!({
                "revision": m.get("revision").unwrap(),
                "field": m.get("field").unwrap(),
                "enabled": m.get("enabled").unwrap(),
            });
            agent_route(
                db,
                actor,
                "PUT",
                &format!("/friends/{id}/field"),
                &body,
                timing,
                notice,
            )
            .await
        }
        "set_grant" => {
            let m = pv_core::input::fields(args, &["id", "revision", "invite"], &[])?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            let body = json!({
                "revision": m.get("revision").unwrap(),
                "invite": m.get("invite").unwrap(),
            });
            agent_route(
                db,
                actor,
                "PUT",
                &format!("/friends/{id}/access"),
                &body,
                timing,
                notice,
            )
            .await
        }
        "find_person" => {
            agent_route(db, actor, "POST", "/people/lookup", args, timing, notice).await
        }
        "resolve_friend" => {
            agent_route(db, actor, "POST", "/friends/resolve", args, timing, notice).await
        }
        "friend_request" => agent_route(db, actor, "POST", "/friends", args, timing, notice).await,
        "answer_friend" => {
            let m = obj.ok_or_else(pv_core::Problem::invalid_input)?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            let body = json!({
                "revision": m.get("revision").cloned().unwrap_or(Value::Null),
                "decision": m.get("decision").cloned().unwrap_or(Value::Null),
            });
            agent_route(
                db,
                actor,
                "PUT",
                &format!("/friends/{id}"),
                &body,
                timing,
                notice,
            )
            .await
        }
        "practice_decision" => hosted_practice_decision(db, actor, args, timing, notice).await,
        "list_requests" => {
            pv_core::input::fields(args, &[], &[])?;
            agent_route(db, actor, "GET", "/requests", &empty, timing, notice).await
        }
        "receipts" => {
            pv_core::input::fields(args, &[], &[])?;
            agent_route(db, actor, "GET", "/receipts", &empty, timing, notice).await
        }
        _ => Err(pv_core::Problem::not_found("unknown_tool")),
    }
}

/// Stateless JSON-RPC 2.0 MCP handler over Streamable HTTP for hosted Dots/Muse connections.
pub async fn handle_hosted_mcp(
    db: &Client,
    actor: &Actor,
    body: &Value,
    timing: ReleaseTiming,
    notice: &Notice,
) -> (u16, Option<Value>) {
    let Some(obj) = body.as_object() else {
        return (
            400,
            Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request" }
            })),
        );
    };
    let id = obj.get("id").cloned();
    let method = obj.get("method").and_then(Value::as_str).unwrap_or("");
    let params = obj.get("params").cloned().unwrap_or_else(|| json!({}));

    // Notifications (no id) return 202 Accepted with empty body.
    if id.is_none() {
        return (202, None);
    }
    let req_id = id.unwrap();

    match method {
        "initialize" => {
            let proto = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2025-11-25");
            (
                200,
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": { "tools": { "listChanged": false } },
                        "serverInfo": { "name": "pocketvegas", "version": "1.0.0" }
                    }
                })),
            )
        }
        "ping" => (
            200,
            Some(json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })),
        ),
        "tools/list" => (
            200,
            Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "tools": hosted_tools_list() }
            })),
        ),
        "tools/call" => {
            let tool_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            match call_hosted_tool(db, actor, tool_name, &args, timing, notice).await {
                Ok(val) => (
                    200,
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{ "type": "text", "text": serde_json::to_string(&val).unwrap_or_default() }]
                        }
                    })),
                ),
                Err(err) => {
                    let msg = if err.code == "unknown_tool" {
                        return (
                            200,
                            Some(json!({
                                "jsonrpc": "2.0",
                                "id": req_id,
                                "error": { "code": -32602, "message": format!("Unknown tool: {tool_name}") }
                            })),
                        );
                    } else {
                        err.code
                    };
                    (
                        200,
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": {
                                "isError": true,
                                "content": [{ "type": "text", "text": msg }]
                            }
                        })),
                    )
                }
            }
        }
        _ => (
            200,
            Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "error": { "code": -32601, "message": "Method not found" }
            })),
        ),
    }
}
