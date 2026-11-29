use std::io::{self, Read};
use std::path::{Path, PathBuf};

use pv_connector::caldav::{CaldavConfig, caldav};
use pv_connector::chat_identity::{attest_claude_call, native_chat_namespace};
use pv_connector::client::{agent_api, link_device, poll_inbox, read_agent_credentials};
use pv_connector::conversation::ChatBinding;
use pv_connector::delivery::{ReceiptSink, deliver};
use pv_connector::error::{ConnError, Result};
use pv_connector::intents::{interpret, perform};
use pv_connector::mcp::{run_background, serve_stdio};
use pv_connector::meetings::{MeetingHost, StatusArgs, parse_meeting_sentence};
use pv_connector::private_record::{check_private_mode, home_dir};
use pv_connector::profile::configure_delegate;
use pv_connector::protected_chat::{protected_chat, run_internal_probe, run_internal_relay};
use pv_connector::setup::{build_mcpb, ensure_device, setup};
use serde_json::Value;
use tokio::sync::watch;
use uuid::Uuid;

fn resolve_path(p: &str) -> Result<PathBuf> {
    let pb = PathBuf::from(p);
    if pb.is_absolute() {
        Ok(pb)
    } else {
        Ok(std::env::current_dir()?.join(pb))
    }
}

fn default_agent_file() -> Result<PathBuf> {
    if let Ok(env_file) = std::env::var("PV_AGENT_FILE")
        && !env_file.is_empty()
    {
        return resolve_path(&env_file);
    }
    Ok(home_dir()?
        .join(".config")
        .join("pocketvegas")
        .join("agent.json"))
}

async fn read_code_from_stdin() -> Result<String> {
    eprintln!("Paste the one-time PocketVegas pairing code, then press Enter.");
    let mut line = String::new();
    let n = io::stdin().read_line(&mut line)?;
    if n == 0 {
        return Err(ConnError::new("A pairing code is required"));
    }
    let trimmed = line.trim().to_string();
    if trimmed.is_empty() {
        return Err(ConnError::new("A pairing code is required"));
    }
    Ok(trimmed)
}

fn is_meeting_chat_sentence(text: &str) -> bool {
    let low = text.trim().to_ascii_lowercase();
    low.starts_with("find a time for dinner")
        || low.starts_with("schedule meeting")
        || low.starts_with("schedule a meeting")
}

async fn run() -> Result<()> {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let cmd = argv.first().map(String::as_str).unwrap_or("");
    let args = if argv.len() > 1 { &argv[1..] } else { &[] };

    match cmd {
        "_relay" => {
            let kind = args.first().map(String::as_str).unwrap_or("mcp");
            return run_internal_relay(kind).await;
        }
        "_probe" => {
            return run_internal_probe(args);
        }
        "build-mcpb" => {
            let out_dir = args
                .first()
                .map(|s| resolve_path(s))
                .transpose()?
                .ok_or_else(|| ConnError::new("Use build-mcpb OUTPUT_DIR [BINARY_PATH]"))?;
            let bin_path = match args.get(1) {
                Some(p) => resolve_path(p)?,
                None => std::env::current_exe()?,
            };
            build_mcpb(&bin_path, &out_dir)?;
            return Ok(());
        }
        "caldav-provider" => {
            let cfg_file = args
                .first()
                .map(|s| resolve_path(s))
                .transpose()?
                .ok_or_else(|| ConnError::new("Owner calendar operation unavailable."))?;
            check_private_mode(&cfg_file, "Calendar settings must be private")?;
            let cfg: CaldavConfig = serde_json::from_str(&std::fs::read_to_string(&cfg_file)?)?;
            let mut input_str = String::new();
            io::stdin().read_to_string(&mut input_str)?;
            let input: Value = serde_json::from_str(&input_str)?;
            let out = caldav(&cfg, &input).await?;
            println!("{}", serde_json::to_string(&out)?);
            return Ok(());
        }
        "protected-chat" => {
            let (Some(host), Some(origin), Some(id)) = (args.first(), args.get(1), args.get(2))
            else {
                return Err(ConnError::new("Use protected-chat HOST ORIGIN AGENT_ID"));
            };
            return protected_chat(host, origin, id, read_code_from_stdin).await;
        }
        "setup" => {
            let (Some(host), Some(origin), Some(id)) = (args.first(), args.get(1), args.get(2))
            else {
                return Err(ConnError::new("Use setup HOST ORIGIN AGENT_ID"));
            };
            let exe = std::env::current_exe()?;
            return setup(host, origin, id, &exe, read_code_from_stdin).await;
        }
        "delegate-configure" | "delegate-source" => {
            if args.len() < 2 || (cmd == "delegate-configure" && args.len() != 2) {
                return Err(ConnError::new(
                    "Provide the connection file and the absolute local profile file or provider command.",
                ));
            }
            let conn_file = resolve_path(&args[0])?;
            let target = Path::new(&args[1]);
            let extra = if cmd == "delegate-source" {
                Some(args[2..].to_vec())
            } else {
                None
            };
            let out = configure_delegate(&conn_file, target, extra)?;
            println!("{}", serde_json::to_string(&out)?);
            return Ok(());
        }
        "claude-pretool" => {
            if args.len() != 1 {
                return Err(ConnError::new("Missing connection file"));
            }
            let mut buf = Vec::new();
            io::stdin().take(1024 * 1024 + 1).read_to_end(&mut buf)?;
            if buf.len() > 1024 * 1024 {
                return Err(ConnError::new("Invalid host attestation"));
            }
            let event: Value = serde_json::from_slice(&buf)?;
            attest_claude_call(&resolve_path(&args[0])?, &event)?;
            return Ok(());
        }
        "pair" => {
            let origin = args
                .first()
                .ok_or_else(|| ConnError::new("Use pair ORIGIN"))?;
            let file = default_agent_file()?;
            let code = read_code_from_stdin().await?;
            let linked = link_device(origin, &code, &file, None, None).await?;
            println!("Linked {}", linked.name);
            return Ok(());
        }
        _ => {}
    }

    let mut file = default_agent_file()?;
    if matches!(
        cmd,
        "host-mcp"
            | "chat-mcp"
            | "meetings-configure"
            | "meetings-listen"
            | "meetings-receive-in"
            | "meetings-chat"
            | "meetings-status"
    ) {
        let p = args
            .first()
            .ok_or_else(|| ConnError::new("Provide the path to this connection’s agent.json"))?;
        file = resolve_path(p)?;
    }

    if cmd == "desktop-extension" {
        let origin =
            std::env::var("PV_ORIGIN").map_err(|_| ConnError::new("PV_ORIGIN is required"))?;
        let agent_id =
            std::env::var("PV_AGENT_ID").map_err(|_| ConnError::new("PV_AGENT_ID is required"))?;
        let pair_code = std::env::var("PV_PAIRING_CODE").ok();
        let loc = ensure_device("claude-desktop", &origin, &agent_id, || async move {
            pair_code
                .filter(|c| !c.trim().is_empty())
                .ok_or_else(|| ConnError::new("A pairing code is required"))
        })
        .await?;
        file = loc.file;
    }

    let api = agent_api(&file)?;
    if (cmd == "serve" || cmd.starts_with("meetings-"))
        && api
            .get("/notice")
            .await?
            .get("mode")
            .and_then(Value::as_str)
            == Some("onboarding")
    {
        return Err(ConnError::new(
            "Background delivery and meetings are unavailable in the onboarding pilot. Use the MCP connection for friends and settings.",
        ));
    }

    if cmd.starts_with("meetings-") || (cmd == "chat" && is_meeting_chat_sentence(&args.join(" ")))
    {
        let meetings = MeetingHost::new(api.clone(), file.clone(), None);
        match cmd {
            "meetings-configure" => {
                let settings = args.get(1).ok_or_else(|| {
                    ConnError::new("Provide your private owner-host settings file.")
                })?;
                let out = meetings.configure(&resolve_path(settings)?).await?;
                println!("{}", serde_json::to_string(&out)?);
            }
            "meetings-receive-in" => {
                let thread = args
                    .get(1)
                    .ok_or_else(|| ConnError::new("Provide the target chat ID."))?;
                let status = api.get("/connector/status").await?;
                let host = status.get("host").and_then(Value::as_str).unwrap_or("");
                let creds = read_agent_credentials(&file)?;
                let ns = native_chat_namespace(&creds.token, host, thread, None)?;
                let chat = ChatBinding::new(api.clone(), file.clone(), ns)?;
                MeetingHost::new(api, file, Some(chat)).receive_dinners()?;
                println!("Future dinner requests will go to this chat.");
            }
            "meetings-chat" | "chat" => {
                let msg = if cmd == "chat" {
                    args.join(" ")
                } else {
                    args[1..].join(" ")
                };
                let parsed = parse_meeting_sentence(&msg)?;
                let out = meetings.schedule(parsed).await?;
                println!("{}", serde_json::to_string(&out)?);
            }
            "meetings-status" => {
                let person = args[1..].join(" ");
                let out = meetings
                    .status(StatusArgs {
                        person: (!person.trim().is_empty()).then_some(person),
                        ..Default::default()
                    })
                    .await?;
                println!("{}", serde_json::to_string(&out)?);
            }
            "meetings-listen" => {
                let (_stop_tx, stop_rx) = watch::channel(false);
                run_background(|| meetings.tick(), stop_rx).await;
            }
            _ => return Err(ConnError::new("Unknown meeting command")),
        }
        return Ok(());
    }

    if cmd == "serve" {
        let meetings = MeetingHost::new(api.clone(), file.clone(), None);
        let sink = ReceiptSink::for_agent_file(&file)?;
        let (_stop_tx, stop_rx) = watch::channel(false);
        run_background(
            || {
                let meetings = meetings.clone();
                let api = api.clone();
                let sink = sink.clone();
                async move {
                    let active = meetings.tick().await?;
                    let commands = poll_inbox(&api).await?;
                    let receipts = deliver(&api, &sink).await?;
                    Ok(active || commands + receipts > 0)
                }
            },
            stop_rx,
        )
        .await;
        return Ok(());
    }

    if cmd == "chat" {
        let msg = args.join(" ");
        let intent = match interpret(&msg, &[]) {
            Ok(i) => i,
            Err(err) if err.message == "choose_exact_friend" => {
                let dir: Vec<Value> = match api.get("/friends").await {
                    Ok(v) => v.as_array().cloned().unwrap_or_default(),
                    Err(e) if e.status == Some(403) => {
                        let del = api.get("/connector/delegation").await?;
                        del.get("target")
                            .filter(|t| !t.is_null())
                            .cloned()
                            .into_iter()
                            .collect()
                    }
                    Err(e) => return Err(e),
                };
                interpret(&msg, &dir)?
            }
            Err(err) => return Err(err),
        };
        if intent.get("op").and_then(Value::as_str) == Some("receipt") {
            return Err(ConnError::chat_binding_required());
        }
        let result = perform(&api, &intent).await?;
        println!("{}", serde_json::to_string_pretty(&result)?);
        return Ok(());
    }

    if matches!(cmd, "mcp" | "host-mcp" | "desktop-extension" | "chat-mcp") {
        let dedicated = cmd == "chat-mcp";
        let receive_id = if dedicated {
            if args.len() == 1 {
                None
            } else if args.len() == 3
                && args[1] == "--receive"
                && args[2].len() == 36
                && Uuid::parse_str(&args[2]).is_ok()
            {
                Some(args[2].clone())
            } else {
                return Err(ConnError::new("Use chat-mcp FILE [--receive REQUEST_ID]"));
            }
        } else {
            None
        };
        return serve_stdio(api, file, dedicated, receive_id).await;
    }

    Err(ConnError::new(
        "Use pair ORIGIN, serve, mcp, or chat MESSAGE",
    ))
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("{}", err.message);
        std::process::exit(1);
    }
}
