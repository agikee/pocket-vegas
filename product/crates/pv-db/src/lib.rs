use std::env;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use deadpool_postgres::{Manager, ManagerConfig, Object, Pool, RecyclingMethod};
use futures_util::future;
use tokio::sync::broadcast;
use tokio_postgres::{AsyncMessage, Client, Config, NoTls, Notification};

use pv_core::{Problem, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DbRole {
    Api,
    Decision,
    Room,
    Admin,
}

impl DbRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Api => "api",
            Self::Decision => "decision",
            Self::Room => "room",
            Self::Admin => "admin",
        }
    }

    pub fn env_var(self) -> &'static str {
        match self {
            Self::Api => "PV_API_DATABASE_URL",
            Self::Decision => "PV_DECISION_DATABASE_URL",
            Self::Room => "PV_ROOM_DATABASE_URL",
            Self::Admin => "PV_ADMIN_DATABASE_URL",
        }
    }
}

pub fn product_root() -> PathBuf {
    if let Ok(p) = env::var("PV_PRODUCT_ROOT") {
        return PathBuf::from(p);
    }
    // Walk up from current exe or cwd looking for db/migrations
    if let Ok(cwd) = env::current_dir() {
        if cwd.join("db/migrations").is_dir() {
            return cwd;
        }
        if cwd.join("product/db/migrations").is_dir() {
            return cwd.join("product");
        }
    }
    if let Ok(exe) = env::current_exe() {
        for anc in exe.ancestors() {
            if anc.join("db/migrations").is_dir() {
                return anc.to_path_buf();
            }
        }
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

pub fn state_dir() -> PathBuf {
    if let Ok(dir) = env::var("PV_STATE_DIR") {
        return PathBuf::from(dir);
    }
    product_root().join(".local")
}

#[derive(Debug, Clone)]
pub struct DbSettings {
    pub pg_config: Config,
    pub max_size: usize,
}

fn normalize_unix_socket_url(url: &str) -> String {
    // Match node-postgres / libpq behavior: when a URL specifies a Unix socket
    // via `?host=%2F...` or `?host=/...`, omit a placeholder `localhost` authority
    // so tokio-postgres connects strictly over the Unix domain socket instead of
    // trying TCP localhost:5432 first.
    let Some(scheme_end) = url.find("://") else {
        return url.to_string();
    };
    let scheme = &url[..scheme_end];
    if scheme != "postgresql" && scheme != "postgres" {
        return url.to_string();
    }
    let Some(q_pos) = url.find('?') else {
        return url.to_string();
    };
    let query = &url[q_pos + 1..];
    let has_unix_host = query.split('&').any(|pair| {
        pair.strip_prefix("host=")
            .is_some_and(|v| v.starts_with('/') || v.starts_with("%2F") || v.starts_with("%2f"))
    });
    if !has_unix_host {
        return url.to_string();
    }
    let after_scheme = &url[scheme_end + 3..q_pos];
    let Some(path_rel) = after_scheme.find('/') else {
        return url.to_string();
    };
    let authority = &after_scheme[..path_rel];
    let path_and_query = &url[scheme_end + 3 + path_rel..];
    let (userinfo, hostport) = match authority.rsplit_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, authority),
    };
    let host_only = hostport.split(':').next().unwrap_or(hostport);
    if host_only != "localhost" && host_only != "127.0.0.1" {
        return url.to_string();
    }
    let port_suffix = hostport
        .split_once(':')
        .map(|(_, p)| format!(":{p}"))
        .unwrap_or_default();
    match userinfo {
        Some(u) => format!("{scheme}://{u}@{port_suffix}{path_and_query}"),
        None => format!("{scheme}://{port_suffix}{path_and_query}"),
    }
}

fn parse_pg_config(url: &str) -> std::result::Result<Config, tokio_postgres::Error> {
    let normalized = normalize_unix_socket_url(url);
    Config::from_str(&normalized)
}

impl DbSettings {
    pub fn for_role(role: DbRole) -> std::result::Result<Self, String> {
        let conn_url = env::var(role.env_var()).ok().filter(|s| !s.is_empty());
        if env::var("NODE_ENV").ok().as_deref() == Some("production") && conn_url.is_none() {
            return Err(format!("Configure the database URL for {}", role.as_str()));
        }
        let mut cfg = if let Some(url) = conn_url {
            parse_pg_config(&url).map_err(|e| format!("Invalid {}: {e}", role.env_var()))?
        } else {
            let port: u16 = env::var("PV_DB_PORT")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(55479);
            let user = if role == DbRole::Admin {
                "pv_admin".to_string()
            } else {
                format!("pv_{}_local", role.as_str())
            };
            let socket_dir = state_dir().join("socket");
            let mut c = Config::new();
            c.host_path(socket_dir)
                .port(port)
                .dbname("pocketvegas")
                .user(&user);
            c
        };
        cfg.connect_timeout(Duration::from_secs(4));
        if cfg.get_options().is_none() {
            cfg.options("-c statement_timeout=8000 -c idle_in_transaction_session_timeout=15000");
        }
        Ok(Self {
            pg_config: cfg,
            max_size: 16,
        })
    }

    pub fn from_url(url: &str) -> std::result::Result<Self, String> {
        let mut cfg = parse_pg_config(url).map_err(|e| format!("Invalid database URL: {e}"))?;
        cfg.connect_timeout(Duration::from_secs(4));
        if cfg.get_options().is_none() {
            cfg.options("-c statement_timeout=8000 -c idle_in_transaction_session_timeout=15000");
        }
        Ok(Self {
            pg_config: cfg,
            max_size: 16,
        })
    }

    pub fn for_socket(socket_dir: impl AsRef<Path>, port: u16, role: DbRole, dbname: &str) -> Self {
        let user = if role == DbRole::Admin {
            "pv_admin".to_string()
        } else {
            format!("pv_{}_local", role.as_str())
        };
        let mut cfg = Config::new();
        cfg.host_path(socket_dir.as_ref())
            .port(port)
            .dbname(dbname)
            .user(&user)
            .connect_timeout(Duration::from_secs(4))
            .options("-c statement_timeout=8000 -c idle_in_transaction_session_timeout=15000");
        Self {
            pg_config: cfg,
            max_size: 16,
        }
    }

    pub fn with_database(mut self, dbname: &str) -> Self {
        self.pg_config.dbname(dbname);
        self
    }

    pub fn with_application_name(mut self, app_name: &str) -> Self {
        self.pg_config.application_name(app_name);
        self
    }

    pub fn with_no_timeouts(mut self) -> Self {
        self.pg_config.options("");
        self
    }

    pub fn build_pool(&self) -> std::result::Result<Pool, String> {
        let mgr = Manager::from_config(
            self.pg_config.clone(),
            NoTls,
            ManagerConfig {
                recycling_method: RecyclingMethod::Fast,
            },
        );
        Pool::builder(mgr)
            .max_size(self.max_size)
            .build()
            .map_err(|e| format!("Failed to build pool: {e}"))
    }
}

pub async fn verify_role(pool: &Pool, role: DbRole) -> std::result::Result<(), String> {
    if role == DbRole::Admin {
        return Ok(());
    }
    let client = pool
        .get()
        .await
        .map_err(|e| format!("Failed to connect for role check: {e}"))?;
    let row = client
        .query_one(
            "SELECT r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolbypassrls AS elevated,
              ARRAY(SELECT p.rolname::text FROM pg_roles p WHERE p.rolname IN ('pv_api','pv_decision','pv_room') AND pg_has_role(current_user,p.oid,'MEMBER')) AS roles
            FROM pg_roles r WHERE rolname=current_user",
            &[],
        )
        .await
        .map_err(|e| format!("Role check failed: {e}"))?;
    let elevated: bool = row.get("elevated");
    let roles: Vec<String> = row.get("roles");
    let expected = format!("pv_{}", role.as_str());
    if elevated || roles.len() != 1 || roles[0] != expected {
        return Err(format!("Use a dedicated {} database login", role.as_str()));
    }
    Ok(())
}

pub fn map_db_err(err: tokio_postgres::Error) -> Problem {
    if let Some(code) = err.code() {
        eprintln!("Database error code: {}", code.code());
    } else {
        eprintln!("Database connection interrupted");
    }
    Problem::new(503, "temporarily_unavailable")
}

pub fn pg_constraint(err: &tokio_postgres::Error) -> Option<(&str, Option<&str>)> {
    err.as_db_error().map(|d| (d.code().code(), d.constraint()))
}

pub async fn transaction<T, F>(pool: &Pool, run: F) -> Result<T>
where
    F: AsyncFnOnce(&Client) -> Result<T>,
{
    let obj = pool
        .get()
        .await
        .map_err(|_| Problem::new(503, "temporarily_unavailable"))?;
    let client: &Client = &obj;
    if let Err(e) = client.batch_execute("BEGIN").await {
        let _ = Object::take(obj);
        return Err(map_db_err(e));
    }
    match run(client).await {
        Ok(val) => {
            if let Err(e) = client.batch_execute("COMMIT").await {
                let _ = Object::take(obj);
                return Err(map_db_err(e));
            }
            Ok(val)
        }
        Err(err) => {
            if client.batch_execute("ROLLBACK").await.is_err() {
                let _ = Object::take(obj);
            }
            Err(err)
        }
    }
}

pub struct LiveConnection {
    pub client: Client,
    pub notifications: broadcast::Receiver<Notification>,
    pub closed: tokio::sync::watch::Receiver<bool>,
}

/// Opens a dedicated PostgreSQL session whose connection loop actively forwards
/// `LISTEN`/`NOTIFY` messages and signals disconnect via `closed`.
pub async fn connect_live(settings: &DbSettings) -> std::result::Result<LiveConnection, String> {
    let (client, mut connection) = settings
        .pg_config
        .connect(NoTls)
        .await
        .map_err(|e| format!("PostgreSQL connect failed: {e}"))?;
    let (tx, rx) = broadcast::channel(256);
    let (closed_tx, closed_rx) = tokio::sync::watch::channel(false);

    tokio::spawn(async move {
        let mut stream = future::poll_fn(|cx| connection.poll_message(cx));
        loop {
            match (&mut stream).await {
                Some(Ok(AsyncMessage::Notification(n))) => {
                    let _ = tx.send(n);
                }
                Some(Ok(_)) => {}
                Some(Err(_)) | None => {
                    let _ = closed_tx.send(true);
                    break;
                }
            }
        }
    });

    Ok(LiveConnection {
        client,
        notifications: rx,
        closed: closed_rx,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio_postgres::config::Host;

    #[test]
    fn unix_socket_query_param_overrides_localhost() {
        let cfg = parse_pg_config(
            "postgresql://pvapi@localhost/pocketvegas?host=%2Fvar%2Frun%2Fpostgresql",
        )
        .expect("parse unix socket url");
        assert_eq!(
            cfg.get_hosts(),
            &[Host::Unix(PathBuf::from("/var/run/postgresql"))]
        );
        assert_eq!(cfg.get_user(), Some("pvapi"));
        assert_eq!(cfg.get_dbname(), Some("pocketvegas"));

        let tcp = parse_pg_config("postgresql://pvapi:secret@127.0.0.1:5432/pocketvegas")
            .expect("parse tcp url");
        assert_eq!(tcp.get_hosts(), &[Host::Tcp("127.0.0.1".to_string())]);
    }
}
