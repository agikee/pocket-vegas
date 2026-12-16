use std::io::{self, Read};
use std::path::{Path, PathBuf};

use pv_connector::caldav::{CaldavConfig, caldav};
use pv_connector::chat_identity::{attest_claude_call, native_chat_namespace};
use pv_connector::client::{agent_api, link_device, poll_inbox, read_agent_credentials};
use pv_connector::conversation::ChatBinding;
use pv_connector::daemon::{daemon_status, install_daemon, stop_daemon, uninstall_daemon};
use pv_connector::delivery::{ReceiptSink, deliver};
use pv_connector::doctor::{format_doctor_report, run_doctor_with_discovered};
use pv_connector::error::{ConnError, Result};
use pv_connector::intents::{interpret, perform};
use pv_connector::mcp::{run_background, serve_stdio};
use pv_connector::meetings::{MeetingHost, StatusArgs, parse_meeting_sentence};
use pv_connector::private_record::{check_private_mode, home_dir};
use pv_connector::profile::configure_delegate;
use pv_connector::protected_chat::{protected_chat, run_internal_probe, run_internal_relay};
use pv_connector::receipts::{ReceiptsOptions, format_receipts_report, run_receipts};
use pv_connector::setup::{
    SetupOptions, UnlinkOptions, build_mcpb, discover_default_agent_file, ensure_device,
    format_connection_list, format_unlink_report, list_paired_connections,
    multiple_connections_error, print_mcp_config, setup_with_options, unlink_connection,
};
use pv_connector::status::{format_status_report, run_status};
use pv_connector::updater::run_update;
use pv_connector::wizards::{run_init_calendar, run_init_google_calendar, run_init_profile};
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

fn legacy_pair_file() -> Result<PathBuf> {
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

fn resolve_unambiguous_agent_file(explicit: Option<&str>) -> Result<PathBuf> {
    if let Some(p) = explicit {
        return resolve_path(p);
    }
    if let Ok(env_file) = std::env::var("PV_AGENT_FILE")
        && !env_file.is_empty()
    {
        return resolve_path(&env_file);
    }
    let discovered = discover_default_agent_file()?;
    if discovered.all_connections.len() > 1 {
        return Err(multiple_connections_error(&discovered.all_connections));
    }
    Ok(discovered.selected)
}

fn resolve_doctor_agent_file(explicit: Option<&str>) -> Result<(PathBuf, Vec<PathBuf>)> {
    if let Some(p) = explicit {
        return Ok((resolve_path(p)?, Vec::new()));
    }
    if let Ok(env_file) = std::env::var("PV_AGENT_FILE")
        && !env_file.is_empty()
    {
        return Ok((resolve_path(&env_file)?, Vec::new()));
    }
    let discovered = discover_default_agent_file()?;
    Ok((discovered.selected, discovered.all_connections))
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
            let mut opts = SetupOptions::default();
            let mut pos: Vec<&str> = Vec::new();
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--defaults" | "-y" | "--yes" => {
                        opts.defaults = true;
                        i += 1;
                    }
                    "--daemon" => {
                        opts.install_daemon = Some(true);
                        i += 1;
                    }
                    "--no-daemon" => {
                        opts.install_daemon = Some(false);
                        i += 1;
                    }
                    "--calendar" => {
                        let v = args.get(i + 1).ok_or_else(|| {
                            ConnError::new(
                                "--calendar requires agent, macos-calendar, google-calendar, or caldav",
                            )
                        })?;
                        if !matches!(
                            v.as_str(),
                            "agent" | "macos-calendar" | "google-calendar" | "caldav"
                        ) {
                            return Err(ConnError::new(
                                "--calendar must be agent, macos-calendar, google-calendar, or caldav",
                            ));
                        }
                        opts.calendar = Some(v.clone());
                        i += 2;
                    }
                    "--tz" => {
                        let v = args
                            .get(i + 1)
                            .ok_or_else(|| ConnError::new("--tz requires an IANA time zone"))?;
                        opts.time_zone = Some(v.clone());
                        i += 2;
                    }
                    other if other.starts_with('-') => {
                        return Err(ConnError::new(format!(
                            "Unknown setup flag: {other}. Use setup [--defaults] [--calendar agent|macos-calendar|google-calendar|caldav] [--tz IANA_TZ] [--daemon|--no-daemon] HOST ORIGIN AGENT_ID"
                        )));
                    }
                    other => {
                        pos.push(other);
                        i += 1;
                    }
                }
            }
            let (Some(host), Some(origin), Some(id)) = (pos.first(), pos.get(1), pos.get(2)) else {
                return Err(ConnError::new(
                    "Use setup [--defaults] [--calendar agent|macos-calendar|google-calendar|caldav] [--tz IANA_TZ] [--daemon|--no-daemon] HOST ORIGIN AGENT_ID",
                ));
            };
            let exe = std::env::current_exe()?;
            return setup_with_options(host, origin, id, &exe, opts, read_code_from_stdin).await;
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
        "--version" | "-V" | "version" => {
            println!("pocketvegas {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        "--help" | "-h" | "help" => {
            println!(
                "PocketVegas connector v{}\n\n\
                 Setup & diagnostics:\n\
                   setup HOST ORIGIN AGENT_ID           Pair an agent and register your MCP host (codex, claude-code, claude-desktop, cursor, windsurf, vscode, gemini-cli, antigravity, generic)\n\
                   print-config HOST AGENT_ID           Print standard MCP JSON config for a paired local agent\n\
                   pair ORIGIN                          Pair a standalone credential file\n\
                   list [--json]                        List paired local agent connections (non-secret metadata only)\n\
                   status [--json] [AGENT_ID_OR_FILE]   Show read-only status, daemon state, and readiness for paired agents\n\
                   receipts [--friend HANDLE_OR_NAME] [--limit N] [--json] [AGENT_ID_OR_FILE]\n\
                                                        List released 5-field decision receipts without mutating server state\n\
                   unlink [AGENT_ID_OR_FILE] [--dry-run] [--keep-host-config] [--json]\n\
                                                        Remove a paired local connection, daemon, and host MCP registration\n\
                   next-action [--json] [practice|friend] [AGENT_FILE]\n\
                                                        Show the single next readiness step for this connection\n\
                   doctor [--json] [AGENT_FILE]         Verify connectivity, permissions, MCP host, profile, calendar & sandbox\n\
                   init-profile [AGENT_FILE]            Interactive owner-only delegate profile wizard (mode 0600)\n\
                   init-calendar [AGENT_FILE]           Interactive CalDAV calendar availability wizard (mode 0600)\n\
                   init-google-calendar [AGENT_FILE]    Connect Google Calendar read-only free/busy via OAuth 2.0 + PKCE\n\
                   init-availability --mode MODE        Configure availability mode (agent, macos-calendar, google-calendar, caldav)\n\
                   daemon install|status|stop|uninstall [AGENT_FILE]\n\
                                                        Manage the background connector service (launchd / systemd)\n\
                   update [--origin URL] [--check] [--target-bin PATH] [AGENT_FILE]\n\
                                                        Verify SHA-256 against /connect/manifest.json and update binary\n\n\
                 Runtime:\n\
                   serve                                Run background delivery and meeting loop\n\
                   mcp | host-mcp FILE | chat-mcp FILE  Run the MCP stdio server\n\
                   protected-chat HOST ORIGIN AGENT_ID  Launch a credential-isolated chat session (Linux bubblewrap)\n\
                   chat MESSAGE                         Send a natural-language intent",
                env!("CARGO_PKG_VERSION")
            );
            return Ok(());
        }
        "daemon" => {
            let sub = args.first().map(String::as_str).unwrap_or("");
            let file = resolve_unambiguous_agent_file(args.get(1).map(String::as_str))?;
            let out = match sub {
                "install" => {
                    let exe = std::env::current_exe()?;
                    install_daemon(&file, &exe)?
                }
                "status" => daemon_status(&file)?,
                "stop" => stop_daemon(&file)?,
                "uninstall" => uninstall_daemon(&file)?,
                _ => {
                    return Err(ConnError::new(
                        "Use daemon install|status|stop|uninstall [AGENT_FILE]",
                    ));
                }
            };
            println!("{}", serde_json::to_string_pretty(&out)?);
            return Ok(());
        }
        "list" => {
            let mut as_json = false;
            for arg in args {
                if arg == "--json" {
                    as_json = true;
                } else {
                    return Err(ConnError::new("Use list [--json]"));
                }
            }
            let items = list_paired_connections()?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&items)?);
            } else {
                println!("{}", format_connection_list(&items));
            }
            return Ok(());
        }
        "status" => {
            let mut as_json = false;
            let mut target: Option<&str> = None;
            for arg in args {
                if arg == "--json" {
                    as_json = true;
                } else if arg.starts_with('-') {
                    return Err(ConnError::new(format!(
                        "Unknown status flag: {arg}. Use status [--json] [AGENT_ID_OR_FILE]"
                    )));
                } else if target.is_none() {
                    target = Some(arg.as_str());
                } else {
                    return Err(ConnError::new("Use status [--json] [AGENT_ID_OR_FILE]"));
                }
            }
            let report = run_status(target).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("{}", format_status_report(&report));
            }
            return Ok(());
        }
        "receipts" => {
            const USAGE: &str =
                "Use receipts [--friend HANDLE_OR_NAME] [--limit N] [--json] [AGENT_ID_OR_FILE]";
            let mut opts = ReceiptsOptions::default();
            let mut as_json = false;
            let mut i = 0;
            while i < args.len() {
                let arg = args[i].as_str();
                if arg == "--json" {
                    as_json = true;
                    i += 1;
                } else if arg == "--friend" {
                    if opts.friend.is_some() {
                        return Err(ConnError::new(format!("Duplicate --friend flag. {USAGE}")));
                    }
                    let v = args.get(i + 1).ok_or_else(|| {
                        ConnError::new(format!("--friend requires a handle or name. {USAGE}"))
                    })?;
                    if v.starts_with('-') || v.trim().is_empty() {
                        return Err(ConnError::new(format!(
                            "--friend requires a handle or name. {USAGE}"
                        )));
                    }
                    opts.friend = Some(v.clone());
                    i += 2;
                } else if let Some(v) = arg.strip_prefix("--friend=") {
                    if opts.friend.is_some() {
                        return Err(ConnError::new(format!("Duplicate --friend flag. {USAGE}")));
                    }
                    if v.trim().is_empty() {
                        return Err(ConnError::new(format!(
                            "--friend requires a handle or name. {USAGE}"
                        )));
                    }
                    opts.friend = Some(v.to_string());
                    i += 1;
                } else if arg == "--limit" {
                    if opts.limit.is_some() {
                        return Err(ConnError::new(format!("Duplicate --limit flag. {USAGE}")));
                    }
                    let v = args.get(i + 1).ok_or_else(|| {
                        ConnError::new(format!("--limit requires a positive integer. {USAGE}"))
                    })?;
                    let parsed = v.parse::<usize>().ok().filter(|&n| n >= 1).ok_or_else(|| {
                        ConnError::new(format!(
                            "Invalid --limit value '{v}': expected a positive integer. {USAGE}"
                        ))
                    })?;
                    opts.limit = Some(parsed);
                    i += 2;
                } else if let Some(v) = arg.strip_prefix("--limit=") {
                    if opts.limit.is_some() {
                        return Err(ConnError::new(format!("Duplicate --limit flag. {USAGE}")));
                    }
                    let parsed = v.parse::<usize>().ok().filter(|&n| n >= 1).ok_or_else(|| {
                        ConnError::new(format!(
                            "Invalid --limit value '{v}': expected a positive integer. {USAGE}"
                        ))
                    })?;
                    opts.limit = Some(parsed);
                    i += 1;
                } else if arg.starts_with('-') {
                    return Err(ConnError::new(format!(
                        "Unknown receipts flag: {arg}. {USAGE}"
                    )));
                } else if opts.target.is_none() {
                    opts.target = Some(arg.to_string());
                    i += 1;
                } else {
                    return Err(ConnError::new(USAGE));
                }
            }
            let report = run_receipts(opts).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("{}", format_receipts_report(&report));
            }
            return Ok(());
        }
        "unlink" => {
            let mut opts = UnlinkOptions::default();
            let mut as_json = false;
            let mut target: Option<&str> = None;
            for arg in args {
                match arg.as_str() {
                    "--dry-run" => opts.dry_run = true,
                    "--keep-host-config" => opts.keep_host_config = true,
                    "--json" => as_json = true,
                    other if other.starts_with('-') => {
                        return Err(ConnError::new(format!(
                            "Unknown unlink flag: {other}. Use unlink [AGENT_ID_OR_FILE] [--dry-run] [--keep-host-config] [--json]"
                        )));
                    }
                    other => {
                        if target.is_some() {
                            return Err(ConnError::new(
                                "Use unlink [AGENT_ID_OR_FILE] [--dry-run] [--keep-host-config] [--json]",
                            ));
                        }
                        target = Some(other);
                    }
                }
            }
            let report = unlink_connection(target, opts)?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("{}", format_unlink_report(&report));
            }
            return Ok(());
        }
        "next-action" => {
            let mut as_json = false;
            let mut positional: Vec<&str> = Vec::new();
            for arg in args {
                if arg == "--json" {
                    as_json = true;
                } else if arg.starts_with('-') {
                    return Err(ConnError::new(
                        "Use next-action [--json] [practice|friend] [AGENT_FILE]",
                    ));
                } else {
                    positional.push(arg.as_str());
                }
            }
            if positional.len() > 2 {
                return Err(ConnError::new(
                    "Use next-action [--json] [practice|friend] [AGENT_FILE]",
                ));
            }
            let goal = match positional.first().copied() {
                None => "practice",
                Some("practice") => "practice",
                Some("friend") => "friend",
                Some(other) => {
                    return Err(ConnError::new(format!(
                        "Unknown goal '{other}'. Use next-action [--json] [practice|friend] [AGENT_FILE]"
                    )));
                }
            };
            let file = resolve_unambiguous_agent_file(positional.get(1).copied())?;
            let api = agent_api(&file)?;
            let step = api.get(&format!("/connector/next-action/{goal}")).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&step)?);
            } else {
                let title = step
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("Next action");
                let detail = step.get("detail").and_then(Value::as_str).unwrap_or("");
                println!("{title}");
                if !detail.is_empty() {
                    println!("{detail}");
                }
                if let Some(prompt) = step.get("prompt").and_then(Value::as_str) {
                    println!("Try asking: {prompt}");
                } else if let Some(href) = step.get("href").and_then(Value::as_str) {
                    let label = step
                        .get("label")
                        .and_then(Value::as_str)
                        .unwrap_or("Open in console");
                    println!("Next step: {label} (#{href})");
                }
            }
            return Ok(());
        }
        "doctor" => {
            let mut as_json = false;
            let mut file_arg: Option<&str> = None;
            for arg in args {
                if arg == "--json" {
                    as_json = true;
                } else if !arg.starts_with('-') && file_arg.is_none() {
                    file_arg = Some(arg.as_str());
                } else {
                    return Err(ConnError::new("Use doctor [--json] [AGENT_FILE]"));
                }
            }
            let (file, discovered) = resolve_doctor_agent_file(file_arg)?;
            let report = run_doctor_with_discovered(&file, &discovered).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                println!("{}", format_doctor_report(&report));
            }
            if !report.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                return Err(ConnError::new(
                    "One or more doctor checks failed; see remediation hints above.",
                ));
            }
            return Ok(());
        }
        "print-config" => {
            if args.len() != 2 {
                return Err(ConnError::new("Use print-config HOST AGENT_ID"));
            }
            let out = print_mcp_config(&args[0], &args[1])?;
            println!("{out}");
            return Ok(());
        }
        "init-profile" => {
            let file = resolve_unambiguous_agent_file(args.first().map(String::as_str))?;
            let _ = run_init_profile(&file)?;
            return Ok(());
        }
        "init-calendar" => {
            let file = resolve_unambiguous_agent_file(args.first().map(String::as_str))?;
            let exe = std::env::current_exe()?;
            let _ = run_init_calendar(&file, &exe).await?;
            return Ok(());
        }
        "init-google-calendar" => {
            let mut client_id: Option<String> = None;
            let mut client_secret: Option<String> = None;
            let mut calendar_id: Option<String> = None;
            let mut tz: Option<String> = None;
            let mut file_arg: Option<PathBuf> = None;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--client-id" => {
                        client_id = Some(
                            args.get(i + 1)
                                .ok_or_else(|| ConnError::new("--client-id requires a value"))?
                                .clone(),
                        );
                        i += 2;
                    }
                    "--client-secret" => {
                        client_secret = Some(
                            args.get(i + 1)
                                .ok_or_else(|| ConnError::new("--client-secret requires a value"))?
                                .clone(),
                        );
                        i += 2;
                    }
                    "--calendar-id" => {
                        calendar_id = Some(
                            args.get(i + 1)
                                .ok_or_else(|| ConnError::new("--calendar-id requires a value"))?
                                .clone(),
                        );
                        i += 2;
                    }
                    "--tz" => {
                        tz = Some(
                            args.get(i + 1)
                                .ok_or_else(|| ConnError::new("--tz requires an IANA time zone"))?
                                .clone(),
                        );
                        i += 2;
                    }
                    other if !other.starts_with('-') && file_arg.is_none() => {
                        file_arg = Some(resolve_path(other)?);
                        i += 1;
                    }
                    _ => {
                        return Err(ConnError::new(
                            "Use init-google-calendar [--client-id ID] [--client-secret SECRET] [--calendar-id ID] [--tz TZ] [AGENT_FILE]",
                        ));
                    }
                }
            }
            let file = match file_arg {
                Some(p) => p,
                None => resolve_unambiguous_agent_file(None)?,
            };
            let _ = run_init_google_calendar(
                &file,
                client_id.as_deref(),
                client_secret.as_deref(),
                calendar_id.as_deref(),
                tz.as_deref(),
            )
            .await?;
            return Ok(());
        }
        "init-availability" => {
            let mut mode: Option<String> = None;
            let mut tz: Option<String> = None;
            let mut file_arg: Option<PathBuf> = None;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--mode" => {
                        mode = Some(
                            args.get(i + 1)
                                .ok_or_else(|| {
                                    ConnError::new(
                                        "--mode requires agent, macos-calendar, google-calendar, or caldav",
                                    )
                                })?
                                .clone(),
                        );
                        i += 2;
                    }
                    "--tz" => {
                        tz = Some(
                            args.get(i + 1)
                                .ok_or_else(|| ConnError::new("--tz requires an IANA time zone"))?
                                .clone(),
                        );
                        i += 2;
                    }
                    other if !other.starts_with('-') && file_arg.is_none() => {
                        file_arg = Some(resolve_path(other)?);
                        i += 1;
                    }
                    _ => {
                        return Err(ConnError::new(
                            "Use init-availability --mode agent|macos-calendar|google-calendar|caldav [--tz TZ] [AGENT_FILE]",
                        ));
                    }
                }
            }
            let file = match file_arg {
                Some(p) => p,
                None => resolve_unambiguous_agent_file(None)?,
            };
            let chosen = mode.as_deref().unwrap_or("agent");
            match chosen {
                "caldav" => {
                    let exe = std::env::current_exe()?;
                    let _ = run_init_calendar(&file, &exe).await?;
                }
                "google-calendar" => {
                    let _ =
                        run_init_google_calendar(&file, None, None, None, tz.as_deref()).await?;
                }
                "agent" | "macos-calendar" => {
                    let api = agent_api(&file)?;
                    let host = MeetingHost::new(api, file, None);
                    let res = host
                        .configure_mode(chosen, tz.as_deref(), None, None)
                        .await?;
                    println!("{}", serde_json::to_string_pretty(&res)?);
                }
                _ => {
                    return Err(ConnError::new(
                        "Unsupported availability mode. Use agent, macos-calendar, google-calendar, or caldav.",
                    ));
                }
            }
            return Ok(());
        }
        "update" => {
            let mut explicit_origin: Option<String> = None;
            let mut target_bin: Option<PathBuf> = None;
            let mut file_arg: Option<PathBuf> = None;
            let mut check_only = false;
            let mut i = 0;
            while i < args.len() {
                match args[i].as_str() {
                    "--origin" => {
                        let v = args
                            .get(i + 1)
                            .ok_or_else(|| ConnError::new("--origin requires a URL"))?;
                        explicit_origin = Some(v.clone());
                        i += 2;
                    }
                    "--target-bin" => {
                        let v = args
                            .get(i + 1)
                            .ok_or_else(|| ConnError::new("--target-bin requires a path"))?;
                        target_bin = Some(resolve_path(v)?);
                        i += 2;
                    }
                    "--check" => {
                        check_only = true;
                        i += 1;
                    }
                    other if !other.starts_with('-') && file_arg.is_none() => {
                        file_arg = Some(resolve_path(other)?);
                        i += 1;
                    }
                    _ => {
                        return Err(ConnError::new(
                            "Use update [--origin URL] [--check] [--target-bin PATH] [AGENT_FILE]",
                        ));
                    }
                }
            }
            let target = match target_bin {
                Some(p) => p,
                None => std::env::current_exe()?,
            };
            let agent_file = match file_arg {
                Some(p) => Some(p),
                None => {
                    if let Ok(env_file) = std::env::var("PV_AGENT_FILE")
                        && !env_file.is_empty()
                    {
                        Some(resolve_path(&env_file)?).filter(|p| p.exists())
                    } else {
                        let disc = discover_default_agent_file()?;
                        if disc.all_connections.len() > 1 {
                            if explicit_origin.is_none() {
                                return Err(multiple_connections_error(&disc.all_connections));
                            }
                            None
                        } else if disc.selected.exists() {
                            Some(disc.selected)
                        } else {
                            None
                        }
                    }
                }
            };
            let out = run_update(
                agent_file.as_deref(),
                explicit_origin.as_deref(),
                &target,
                check_only,
            )
            .await?;
            println!("{}", serde_json::to_string_pretty(&out)?);
            return Ok(());
        }
        "pair" => {
            let origin = args
                .first()
                .ok_or_else(|| ConnError::new("Use pair ORIGIN"))?;
            let file = legacy_pair_file()?;
            let code = read_code_from_stdin().await?;
            let linked = link_device(origin, &code, &file, None, None).await?;
            println!("Linked {}", linked.name);
            return Ok(());
        }
        _ => {}
    }

    let mut file = if matches!(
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
        resolve_path(p)?
    } else if cmd == "desktop-extension" {
        PathBuf::new()
    } else {
        resolve_unambiguous_agent_file(None)?
    };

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
