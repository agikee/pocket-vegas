use pv_db::{DbRole, DbSettings, connect_live};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaStatus {
    pub migration_count: i64,
    pub latest_migration: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeRolesStatus {
    pub api_can_login: bool,
    pub decision_can_login: bool,
    pub room_can_login: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnersStatus {
    pub total: i64,
    pub suspended: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentsStatus {
    pub total: i64,
    pub linked: i64,
    pub verified: i64,
    pub revoked: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendshipsStatus {
    pub accepted: i64,
    pub pending: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionsStatus {
    pub open_requests: i64,
    pub released_receipts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthClientsStatus {
    pub active: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelAllowanceStatus {
    pub day: String,
    pub daily_turns: i64,
    pub reserved_turns: i64,
    pub remaining_turns: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdminStatusReport {
    pub schema: SchemaStatus,
    pub runtime_roles: RuntimeRolesStatus,
    pub owners: OwnersStatus,
    pub agents: AgentsStatus,
    pub friendships: FriendshipsStatus,
    pub decisions: DecisionsStatus,
    pub oauth_clients: OAuthClientsStatus,
    pub model_allowance: ModelAllowanceStatus,
}

pub async fn collect_status(settings: &DbSettings) -> Result<AdminStatusReport, String> {
    let conn = connect_live(&settings.clone().with_application_name("pv-admin-status")).await?;
    let db = &conn.client;

    db.batch_execute(
        "BEGIN TRANSACTION READ ONLY; SET LOCAL lock_timeout='5s'; SET LOCAL search_path=pg_catalog,pg_temp",
    )
    .await
    .map_err(|e| format!("Failed to start read-only status transaction: {e}"))?;

    let result = async {
        let schema_row = db
            .query_one(
                "SELECT count(*)::bigint AS migration_count, max(name) AS latest_migration FROM pv.migrations",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read schema migrations: {e}"))?;
        let schema = SchemaStatus {
            migration_count: schema_row.get("migration_count"),
            latest_migration: schema_row.get("latest_migration"),
        };

        let roles_row = db
            .query_one(
                "SELECT \
                   EXISTS( \
                     SELECT 1 FROM pg_roles r \
                     WHERE r.rolcanlogin AND NOT r.rolsuper \
                       AND (r.rolname = 'pv_api' OR pg_has_role(r.oid, 'pv_api', 'MEMBER')) \
                       AND has_database_privilege(r.oid, current_database(), 'CONNECT') \
                   ) AS api_can_login, \
                   EXISTS( \
                     SELECT 1 FROM pg_roles r \
                     WHERE r.rolcanlogin AND NOT r.rolsuper \
                       AND (r.rolname = 'pv_decision' OR pg_has_role(r.oid, 'pv_decision', 'MEMBER')) \
                       AND has_database_privilege(r.oid, current_database(), 'CONNECT') \
                   ) AS decision_can_login, \
                   EXISTS( \
                     SELECT 1 FROM pg_roles r \
                     WHERE r.rolcanlogin AND NOT r.rolsuper \
                       AND (r.rolname = 'pv_room' OR pg_has_role(r.oid, 'pv_room', 'MEMBER')) \
                       AND has_database_privilege(r.oid, current_database(), 'CONNECT') \
                   ) AS room_can_login",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read runtime role status: {e}"))?;
        let runtime_roles = RuntimeRolesStatus {
            api_can_login: roles_row.get("api_can_login"),
            decision_can_login: roles_row.get("decision_can_login"),
            room_can_login: roles_row.get("room_can_login"),
        };

        let owners_row = db
            .query_one(
                "SELECT \
                   count(*)::bigint AS total, \
                   count(*) FILTER (WHERE suspended_at IS NOT NULL)::bigint AS suspended \
                 FROM pv.owners \
                 WHERE practice_for IS NULL",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read owner counts: {e}"))?;
        let owners = OwnersStatus {
            total: owners_row.get("total"),
            suspended: owners_row.get("suspended"),
        };

        let agents_row = db
            .query_one(
                "SELECT \
                   count(*)::bigint AS total, \
                   count(*) FILTER (WHERE a.linked_at IS NOT NULL AND a.revoked_at IS NULL)::bigint AS linked, \
                   count(*) FILTER (WHERE c.verified_at IS NOT NULL AND a.revoked_at IS NULL)::bigint AS verified, \
                   count(*) FILTER (WHERE a.revoked_at IS NOT NULL)::bigint AS revoked \
                 FROM pv.agents a \
                 LEFT JOIN pv.agent_checks c ON c.agent = a.id",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read agent counts: {e}"))?;
        let agents = AgentsStatus {
            total: agents_row.get("total"),
            linked: agents_row.get("linked"),
            verified: agents_row.get("verified"),
            revoked: agents_row.get("revoked"),
        };

        let friends_row = db
            .query_one(
                "SELECT \
                   count(*) FILTER (WHERE f.state = 'accepted')::bigint AS accepted, \
                   count(*) FILTER (WHERE f.state = 'pending')::bigint AS pending \
                 FROM pv.friendships f \
                 JOIN pv.owners s ON s.id = f.sender \
                 JOIN pv.owners r ON r.id = f.recipient \
                 WHERE s.practice_for IS NULL AND r.practice_for IS NULL",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read friendship counts: {e}"))?;
        let friendships = FriendshipsStatus {
            accepted: friends_row.get("accepted"),
            pending: friends_row.get("pending"),
        };

        let decisions_row = db
            .query_one(
                "SELECT \
                   (SELECT count(*)::bigint FROM pv.requests q \
                    WHERE q.status IN ('pending', 'approved') \
                      AND NOT EXISTS (SELECT 1 FROM pv.receipts r WHERE r.id = q.id)) AS open_requests, \
                   (SELECT count(*)::bigint FROM pv.receipts) AS released_receipts",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read decision counts: {e}"))?;
        let decisions = DecisionsStatus {
            open_requests: decisions_row.get("open_requests"),
            released_receipts: decisions_row.get("released_receipts"),
        };

        let oauth_row = db
            .query_one("SELECT count(*)::bigint AS active FROM pv.oauth_clients", &[])
            .await
            .map_err(|e| format!("Failed to read OAuth client count: {e}"))?;
        let oauth_clients = OAuthClientsStatus {
            active: oauth_row.get("active"),
        };

        let allowance_row = db
            .query_opt(
                "SELECT \
                   to_char((statement_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day, \
                   b.daily_turn_limit::bigint AS daily_turns, \
                   CASE \
                     WHEN b.usage_day = (statement_timestamp() AT TIME ZONE 'UTC')::date THEN b.reserved::bigint \
                     ELSE 0::bigint \
                   END AS reserved_turns \
                 FROM pv.model_allowance b \
                 WHERE b.singleton",
                &[],
            )
            .await
            .map_err(|e| format!("Failed to read model allowance: {e}"))?;
        let model_allowance = match allowance_row {
            Some(row) => {
                let daily_turns: i64 = row.get("daily_turns");
                let reserved_turns: i64 = row.get("reserved_turns");
                ModelAllowanceStatus {
                    day: row.get("day"),
                    daily_turns,
                    reserved_turns,
                    remaining_turns: (daily_turns - reserved_turns).max(0),
                }
            }
            None => {
                let today_row = db
                    .query_one(
                        "SELECT to_char((statement_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD') AS day",
                        &[],
                    )
                    .await
                    .map_err(|e| format!("Failed to read current UTC day: {e}"))?;
                ModelAllowanceStatus {
                    day: today_row.get("day"),
                    daily_turns: 0,
                    reserved_turns: 0,
                    remaining_turns: 0,
                }
            }
        };

        Ok::<AdminStatusReport, String>(AdminStatusReport {
            schema,
            runtime_roles,
            owners,
            agents,
            friendships,
            decisions,
            oauth_clients,
            model_allowance,
        })
    }
    .await;

    let _ = db.batch_execute("ROLLBACK").await;
    result
}

pub fn format_status_report(report: &AdminStatusReport) -> String {
    let latest = report.schema.latest_migration.as_deref().unwrap_or("none");
    let role_flag = |ok: bool| if ok { "enabled" } else { "blocked" };
    [
        "PocketVegas database status (read-only)".to_string(),
        format!(
            "Schema: {} migrations applied (latest: {})",
            report.schema.migration_count, latest
        ),
        format!(
            "Runtime roles: pv_api={}, pv_decision={}, pv_room={}",
            role_flag(report.runtime_roles.api_can_login),
            role_flag(report.runtime_roles.decision_can_login),
            role_flag(report.runtime_roles.room_can_login),
        ),
        format!(
            "Owners: {} total, {} suspended",
            report.owners.total, report.owners.suspended
        ),
        format!(
            "Agents: {} total, {} linked, {} verified, {} revoked",
            report.agents.total,
            report.agents.linked,
            report.agents.verified,
            report.agents.revoked
        ),
        format!(
            "Friendships: {} accepted, {} pending",
            report.friendships.accepted, report.friendships.pending
        ),
        format!(
            "Decisions: {} open requests, {} released receipts",
            report.decisions.open_requests, report.decisions.released_receipts
        ),
        format!("OAuth clients: {} active", report.oauth_clients.active),
        format!(
            "Model allowance ({}): {} reserved / {} daily turns ({} remaining)",
            report.model_allowance.day,
            report.model_allowance.reserved_turns,
            report.model_allowance.daily_turns,
            report.model_allowance.remaining_turns
        ),
    ]
    .join("\n")
}

pub async fn run_status(args: &[String]) -> Result<String, String> {
    let mut as_json = false;
    for arg in args {
        if arg == "--json" {
            as_json = true;
        } else {
            return Err(format!(
                "Unknown status argument: {arg}. Use pv-admin status [--json]."
            ));
        }
    }
    let settings = DbSettings::for_role(DbRole::Admin)?;
    let report = collect_status(&settings).await?;
    if as_json {
        serde_json::to_string_pretty(&report).map_err(|e| format!("JSON serialization failed: {e}"))
    } else {
        Ok(format_status_report(&report))
    }
}
