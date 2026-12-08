use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};

use crate::client::read_agent_credentials;
use crate::error::{ConnError, Result};
use crate::private_record::{ensure_private_dir, home_dir};

fn short_id(agent_id: &str) -> String {
    let clean: String = agent_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect();
    if clean.is_empty() {
        "default".to_string()
    } else {
        clean
    }
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn daemon_dir() -> Result<PathBuf> {
    if let Ok(custom) = env::var("PV_DAEMON_DIR")
        && !custom.is_empty()
    {
        return Ok(PathBuf::from(custom));
    }
    let home = home_dir()?;
    if cfg!(target_os = "macos") {
        Ok(home.join("Library").join("LaunchAgents"))
    } else {
        Ok(home.join(".config").join("systemd").join("user"))
    }
}

fn service_label(agent_id: &str) -> String {
    let s = short_id(agent_id);
    if cfg!(target_os = "macos") {
        format!("dev.pocketvegas.connector.{s}")
    } else {
        format!("pocketvegas-{s}.service")
    }
}

pub fn unit_file_path(agent_id: &str) -> Result<PathBuf> {
    let dir = daemon_dir()?;
    let label = service_label(agent_id);
    if cfg!(target_os = "macos") {
        Ok(dir.join(format!("{label}.plist")))
    } else {
        Ok(dir.join(label))
    }
}

fn render_macos_plist(label: &str, exe: &Path, agent_file: &Path, log_path: &Path) -> String {
    let label_x = xml_escape(label);
    let exe_x = xml_escape(&exe.to_string_lossy());
    let agent_x = xml_escape(&agent_file.to_string_lossy());
    let log_x = xml_escape(&log_path.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{label_x}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe_x}</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PV_AGENT_FILE</key>
    <string>{agent_x}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log_x}</string>
  <key>StandardErrorPath</key>
  <string>{log_x}</string>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
"#
    )
}

fn render_linux_unit(exe: &Path, agent_file: &Path) -> String {
    let exe_s = exe.to_string_lossy();
    let agent_s = agent_file.to_string_lossy();
    format!(
        r#"[Unit]
Description=PocketVegas background agent connector
After=network-online.target

[Service]
Type=simple
Environment="PV_AGENT_FILE={agent_s}"
ExecStart="{exe_s}" serve
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
"#
    )
}

fn skip_service_manager() -> bool {
    env::var("PV_DAEMON_NO_SERVICE_MGR").ok().as_deref() == Some("1")
}

fn macos_uid() -> String {
    Command::new("id")
        .arg("-u")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|| "501".to_string())
}

pub fn install_daemon(agent_file: &Path, exe: &Path) -> Result<Value> {
    let creds = read_agent_credentials(agent_file)?;
    let abs_agent = fs::canonicalize(agent_file)?;
    let abs_exe = fs::canonicalize(exe)?;
    let dir = daemon_dir()?;
    fs::create_dir_all(&dir)?;

    let log_dir = abs_agent
        .parent()
        .ok_or_else(|| ConnError::new("Invalid agent credential directory"))?;
    ensure_private_dir(log_dir)?;
    let log_path = log_dir.join("daemon.log");

    let label = service_label(&creds.agent_id);
    let unit_path = unit_file_path(&creds.agent_id)?;
    let content = if cfg!(target_os = "macos") {
        render_macos_plist(&label, &abs_exe, &abs_agent, &log_path)
    } else {
        render_linux_unit(&abs_exe, &abs_agent)
    };

    let mut f = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&unit_path)?;
    f.write_all(content.as_bytes())?;
    f.sync_all()?;

    let mut active = false;
    if !skip_service_manager() {
        if cfg!(target_os = "macos") {
            let domain = format!("gui/{}", macos_uid());
            let _ = Command::new("launchctl")
                .args(["bootout", &domain, &unit_path.to_string_lossy()])
                .output();
            let status = Command::new("launchctl")
                .args(["bootstrap", &domain, &unit_path.to_string_lossy()])
                .status();
            active = status.is_ok_and(|s| s.success());
        } else {
            let _ = Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .output();
            let status = Command::new("systemctl")
                .args(["--user", "enable", "--now", &label])
                .status();
            active = status.is_ok_and(|s| s.success());
        }
    }

    Ok(json!({
        "action": "install",
        "service": label,
        "unitPath": unit_path.to_string_lossy(),
        "agentFile": abs_agent.to_string_lossy(),
        "binary": abs_exe.to_string_lossy(),
        "active": active,
    }))
}

pub fn daemon_status(agent_file: &Path) -> Result<Value> {
    let creds = read_agent_credentials(agent_file)?;
    let label = service_label(&creds.agent_id);
    let unit_path = unit_file_path(&creds.agent_id)?;
    let installed = unit_path.is_file();
    let mut running = false;
    if installed && !skip_service_manager() {
        if cfg!(target_os = "macos") {
            let target = format!("gui/{}/{}", macos_uid(), label);
            running = Command::new("launchctl")
                .args(["print", &target])
                .output()
                .is_ok_and(|o| o.status.success());
        } else {
            running = Command::new("systemctl")
                .args(["--user", "is-active", "--quiet", &label])
                .status()
                .is_ok_and(|s| s.success());
        }
    }
    Ok(json!({
        "service": label,
        "installed": installed,
        "running": running,
        "unitPath": unit_path.to_string_lossy(),
    }))
}

pub fn stop_daemon(agent_file: &Path) -> Result<Value> {
    let creds = read_agent_credentials(agent_file)?;
    let label = service_label(&creds.agent_id);
    let unit_path = unit_file_path(&creds.agent_id)?;
    if !skip_service_manager() {
        if cfg!(target_os = "macos") {
            let domain = format!("gui/{}", macos_uid());
            let _ = Command::new("launchctl")
                .args(["bootout", &domain, &unit_path.to_string_lossy()])
                .output();
        } else {
            let _ = Command::new("systemctl")
                .args(["--user", "stop", &label])
                .output();
        }
    }
    Ok(json!({
        "action": "stop",
        "service": label,
        "unitPath": unit_path.to_string_lossy(),
    }))
}

pub fn uninstall_daemon_by_id(agent_id: &str) -> Result<Value> {
    let label = service_label(agent_id);
    let unit_path = unit_file_path(agent_id)?;
    if !skip_service_manager() {
        if cfg!(target_os = "macos") {
            let domain = format!("gui/{}", macos_uid());
            let _ = Command::new("launchctl")
                .args(["bootout", &domain, &unit_path.to_string_lossy()])
                .output();
        } else {
            let _ = Command::new("systemctl")
                .args(["--user", "disable", "--now", &label])
                .output();
        }
    }
    let removed = if unit_path.exists() {
        fs::remove_file(&unit_path)?;
        true
    } else {
        false
    };
    if !skip_service_manager() && !cfg!(target_os = "macos") {
        let _ = Command::new("systemctl")
            .args(["--user", "daemon-reload"])
            .output();
    }
    Ok(json!({
        "action": "uninstall",
        "service": label,
        "removed": removed,
        "unitPath": unit_path.to_string_lossy(),
    }))
}

pub fn uninstall_daemon(agent_file: &Path) -> Result<Value> {
    let creds = read_agent_credentials(agent_file)?;
    uninstall_daemon_by_id(&creds.agent_id)
}

pub fn restart_if_installed(agent_file: &Path, exe: &Path) -> Result<bool> {
    let creds = match read_agent_credentials(agent_file) {
        Ok(c) => c,
        Err(_) => return Ok(false),
    };
    let unit_path = unit_file_path(&creds.agent_id)?;
    if !unit_path.is_file() {
        return Ok(false);
    }
    let _ = install_daemon(agent_file, exe)?;
    Ok(true)
}
