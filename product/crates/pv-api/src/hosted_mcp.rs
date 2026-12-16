use pv_core::error::Result;
use pv_core::model_provider::Notice;
use pv_core::types::{Actor, ReleaseTiming};
use serde_json::{Value, json};
use tokio_postgres::Client;

use crate::agent_routes::agent_route;
use crate::practice::hosted_practice_decision;
use crate::requests::{approve_request, start_request_with_status};

fn hosted_tools_list() -> Value {
    json!([
        {
            "name": "connection_status",
            "description": "Confirm this connection and return the name and ID of the paired PocketVegas agent.",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "next_action",
            "description": "Check what this connection needs for a fictional practice decision or a numbered decision with a friend. Returns one next step without reading chat or receipt history.",
            "inputSchema": {
                "type": "object",
                "properties": { "goal": { "type": "string", "enum": ["practice", "friend"] } },
                "additionalProperties": false
            },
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
            "name": "create_request",
            "description": "Start a private numbered decision request (1-8 options) with an accepted friend. Never send private option labels, titles, or context — only optionCount and the option numbers your owner accepts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "friend": { "type": "string", "format": "uuid" },
                    "optionCount": { "type": "integer", "minimum": 1, "maximum": 8 },
                    "accepted": {
                        "type": "array",
                        "items": { "type": "integer", "minimum": 1, "maximum": 8 }
                    },
                    "proposal": { "type": "string", "format": "uuid" },
                    "key": { "type": "string", "format": "uuid" }
                },
                "required": ["friend", "optionCount", "accepted"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "answer_request",
            "description": "Approve or decline a received numbered decision request. Use the current revision from list_requests and supply accepted option numbers when approving.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" },
                    "revision": { "type": "integer", "minimum": 1 },
                    "decision": { "type": "string", "enum": ["approve", "decline"] },
                    "accepted": {
                        "type": "array",
                        "items": { "type": "integer", "minimum": 1, "maximum": 8 }
                    }
                },
                "required": ["id", "revision", "decision"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "withdraw_request",
            "description": "Withdraw an open decision request before its cutoff deadline.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" },
                    "revision": { "type": "integer", "minimum": 1 }
                },
                "required": ["id", "revision"],
                "additionalProperties": false
            },
            "annotations": { "readOnlyHint": false }
        },
        {
            "name": "receipt",
            "description": "Read one released five-field decision receipt by request id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "id": { "type": "string", "format": "uuid" }
                },
                "required": ["id"],
                "additionalProperties": false
            },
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
        "next_action" => {
            let m = pv_core::input::fields(args, &[], &["goal"])?;
            let goal = match m.get("goal") {
                None => "practice",
                Some(v) => pv_core::input::choice(Some(v), &["practice", "friend"])?,
            };
            agent_route(
                db,
                actor,
                "GET",
                &format!("/connector/next-action/{goal}"),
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
            let m = pv_core::input::fields(args, &["id", "revision", "decision"], &[])?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            let body = json!({
                "revision": m.get("revision").unwrap(),
                "decision": m.get("decision").unwrap(),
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
        "create_request" => {
            actor.require_scope("requests")?;
            let agent = actor
                .agent
                .as_ref()
                .ok_or_else(|| pv_core::Problem::forbidden("agent_required"))?;
            let m = pv_core::input::fields(
                args,
                &["friend", "optionCount", "accepted"],
                &["proposal", "key"],
            )?;
            let friend_id = pv_core::input::uuid_str(m.get("friend"))?;
            let proposal = match m.get("proposal") {
                Some(v) => pv_core::input::uuid_str(Some(v))?,
                None => uuid::Uuid::new_v4(),
            };
            let key = match m.get("key") {
                Some(v) => pv_core::input::uuid_str(Some(v))?,
                None => uuid::Uuid::new_v4(),
            };
            let body = json!({
                "key": key,
                "friend": friend_id,
                "proposal": proposal,
                "optionCount": m.get("optionCount").unwrap(),
                "accepted": m.get("accepted").unwrap(),
            });
            let (id, created) =
                start_request_with_status(db, actor, &body, timing, notice, false).await?;
            if created {
                let incoming_row = db
                    .query_opt(
                        "SELECT ab.id AS incoming_id, ab.host AS incoming_host, \
                                ab.revoked_at IS NULL AS not_revoked, \
                                ab.linked_at IS NOT NULL AS is_linked, \
                                ab.token_hash IS NOT NULL AS has_token, \
                                ab.scopes @> ARRAY['requests','receipts'] AS has_scopes, \
                                EXISTS (SELECT 1 FROM pv.hosted_grants hg WHERE hg.agent = ab.id) AS has_grant \
                         FROM pv.friendships f \
                         JOIN pv.owners ob ON ob.id = CASE WHEN f.sender = $1 THEN f.recipient ELSE f.sender END \
                         JOIN pv.agents ab ON ab.id = ob.incoming_agent AND ab.owner_id = ob.id \
                         WHERE f.id = $2",
                        &[&actor.owner, &friend_id],
                    )
                    .await
                    .map_err(pv_db::map_db_err)?;
                if let Some(inc) = incoming_row {
                    let inc_id: uuid::Uuid = inc.get("incoming_id");
                    let inc_host: String = inc.get("incoming_host");
                    let not_revoked: bool = inc.get("not_revoked");
                    let is_linked: bool = inc.get("is_linked");
                    let has_token: bool = inc.get("has_token");
                    let has_scopes: bool = inc.get("has_scopes");
                    let has_grant: bool = inc.get("has_grant");
                    let is_active_local =
                        !matches!(inc_host.as_str(), "remote-mcp" | "dots" | "muse")
                            && not_revoked
                            && has_token
                            && has_scopes;
                    let is_active_remote = matches!(inc_host.as_str(), "remote-mcp" | "dots")
                        && not_revoked
                        && is_linked
                        && has_grant
                        && has_scopes;
                    if is_active_local {
                        let dest = db
                            .query_opt(
                                "SELECT agent_b, notice, consent_b, incoming_rev, grant_rev, sender_rev, receiver_rev \
                                 FROM pv.conversation_destination($1, $2, $3)",
                                &[&agent.id, &friend_id, &notice.version],
                            )
                            .await
                            .map_err(pv_db::map_db_err)?
                            .ok_or_else(|| {
                                pv_core::Problem::conflict("conversation_route_unavailable")
                            })?;
                        let agent_b: uuid::Uuid = dest.get("agent_b");
                        let d_notice: String = dest.get("notice");
                        let d_consent_b: i32 = dest.get("consent_b");
                        let d_incoming_rev: i32 = dest.get("incoming_rev");
                        let d_grant_rev: i32 = dest.get("grant_rev");
                        let d_sender_rev: i32 = dest.get("sender_rev");
                        let d_receiver_rev: i32 = dest.get("receiver_rev");
                        db.execute(
                            "UPDATE pv.requests SET conversation_scoped=true,agent_b=$2 WHERE id=$1",
                            &[&id, &agent_b],
                        )
                        .await
                        .map_err(pv_db::map_db_err)?;
                        db.execute(
                            "INSERT INTO pv.conversation_rooms(request_id,kind,notice,consent_b,incoming_rev,grant_rev,sender_rev,receiver_rev) \
                             VALUES($1,'request',$2,$3,$4,$5,$6,$7)",
                            &[
                                &id,
                                &d_notice,
                                &d_consent_b,
                                &d_incoming_rev,
                                &d_grant_rev,
                                &d_sender_rev,
                                &d_receiver_rev,
                            ],
                        )
                        .await
                        .map_err(pv_db::map_db_err)?;
                        let auth_ok: bool = db
                            .query_one(
                                "SELECT EXISTS (SELECT 1 FROM pv.conversation_authority($1, $2)) AS ok",
                                &[&id, &notice.version],
                            )
                            .await
                            .map_err(pv_db::map_db_err)?
                            .get("ok");
                        pv_core::error::ensure(auth_ok, 403, "conversation_unavailable")?;
                    } else if is_active_remote {
                        db.execute(
                            "UPDATE pv.requests SET agent_b=$2 WHERE id=$1",
                            &[&id, &inc_id],
                        )
                        .await
                        .map_err(pv_db::map_db_err)?;
                    }
                }
            }
            Ok(json!({ "id": id, "proposal": proposal, "key": key }))
        }
        "answer_request" => {
            actor.require_scope("requests")?;
            let m = pv_core::input::fields(args, &["id", "revision", "decision"], &["accepted"])?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            let decision = pv_core::input::choice(m.get("decision"), &["approve", "decline"])?;
            let body = if decision == "approve" {
                json!({
                    "decision": decision,
                    "revision": m.get("revision").unwrap(),
                    "accepted": m.get("accepted").cloned().unwrap_or(Value::Null),
                })
            } else {
                json!({
                    "decision": decision,
                    "revision": m.get("revision").unwrap(),
                })
            };
            approve_request(db, actor, &id.to_string(), &body, timing, notice).await
        }
        "withdraw_request" => {
            actor.require_scope("requests")?;
            let m = pv_core::input::fields(args, &["id", "revision"], &[])?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            let body = json!({
                "decision": "withdraw",
                "revision": m.get("revision").unwrap(),
            });
            approve_request(db, actor, &id.to_string(), &body, timing, notice).await
        }
        "receipt" => {
            let m = pv_core::input::fields(args, &["id"], &[])?;
            let id = pv_core::input::uuid_str(m.get("id"))?;
            agent_route(
                db,
                actor,
                "GET",
                &format!("/receipts/{id}"),
                &empty,
                timing,
                notice,
            )
            .await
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
    let invalid_request = || {
        (
            400,
            Some(json!({
                "jsonrpc": "2.0",
                "id": Value::Null,
                "error": { "code": -32600, "message": "Invalid Request" }
            })),
        )
    };
    let Some(obj) = body.as_object() else {
        return invalid_request();
    };
    if obj.get("jsonrpc").and_then(Value::as_str) != Some("2.0") {
        return invalid_request();
    }
    let Some(method) = obj
        .get("method")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
    else {
        return invalid_request();
    };
    let id = match obj.get("id") {
        None => None,
        Some(v) if v.is_string() || v.is_number() || v.is_null() => Some(v.clone()),
        Some(_) => return invalid_request(),
    };
    let params = match obj.get("params") {
        None | Some(Value::Null) => json!({}),
        Some(v) if v.is_object() => v.clone(),
        Some(_) => {
            return match id {
                Some(req_id) => (
                    200,
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32602, "message": "Invalid params" }
                    })),
                ),
                None => invalid_request(),
            };
        }
    };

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
                        "capabilities": {
                            "tools": { "listChanged": false },
                            "prompts": { "listChanged": false },
                            "resources": { "subscribe": false, "listChanged": false }
                        },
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
        "prompts/list" => (
            200,
            Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "prompts": pv_core::prompts::list_prompts(true) }
            })),
        ),
        "prompts/get" => match pv_core::prompts::get_prompt(&params, true) {
            Ok(result) => (
                200,
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": result
                })),
            ),
            Err(message) => (
                200,
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32602, "message": message }
                })),
            ),
        },
        "resources/list" => (
            200,
            Some(json!({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": { "resources": pv_core::resources::list_resources() }
            })),
        ),
        "resources/read" => match pv_core::resources::parse_resource_uri(&params) {
            Err(message) => (
                200,
                Some(json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32602, "message": message }
                })),
            ),
            Ok(kind) => {
                use pv_core::resources::{
                    ResourceKind, privacy_contract_markdown, resource_contents,
                };
                let empty = json!({});
                let text_res: Result<String> = match kind {
                    ResourceKind::PrivacyContract => Ok(privacy_contract_markdown().to_string()),
                    ResourceKind::ConnectionStatus => agent_route(
                        db,
                        actor,
                        "GET",
                        "/connector/status-readonly",
                        &empty,
                        timing,
                        notice,
                    )
                    .await
                    .map(|v| serde_json::to_string(&v).unwrap_or_default()),
                    ResourceKind::ReadinessPractice => agent_route(
                        db,
                        actor,
                        "GET",
                        "/connector/next-action/practice",
                        &empty,
                        timing,
                        notice,
                    )
                    .await
                    .map(|v| serde_json::to_string(&v).unwrap_or_default()),
                    ResourceKind::ReadinessFriend => agent_route(
                        db,
                        actor,
                        "GET",
                        "/connector/next-action/friend",
                        &empty,
                        timing,
                        notice,
                    )
                    .await
                    .map(|v| serde_json::to_string(&v).unwrap_or_default()),
                };
                match text_res {
                    Ok(text) => (
                        200,
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "result": resource_contents(kind, text)
                        })),
                    ),
                    Err(err) => (
                        200,
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32603, "message": err.code }
                        })),
                    ),
                }
            }
        },
        "tools/call" => {
            let Some(tool_name) = params
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return (
                    200,
                    Some(json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32602, "message": "Invalid params" }
                    })),
                );
            };
            let args = match params.get("arguments") {
                None | Some(Value::Null) => json!({}),
                Some(v) if v.is_object() => v.clone(),
                Some(_) => {
                    return (
                        200,
                        Some(json!({
                            "jsonrpc": "2.0",
                            "id": req_id,
                            "error": { "code": -32602, "message": "Invalid params" }
                        })),
                    );
                }
            };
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
                                "error": { "code": -32602, "message": "Unknown tool" }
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
