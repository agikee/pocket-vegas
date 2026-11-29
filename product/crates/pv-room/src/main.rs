use std::env;
use std::process::ExitCode;

#[tokio::main]
async fn main() -> ExitCode {
    let role = env::args().nth(1).unwrap_or_default();
    match pv_room::worker::run_worker(&role).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(msg) => {
            eprintln!("{msg}");
            ExitCode::FAILURE
        }
    }
}
