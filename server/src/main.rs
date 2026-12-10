use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use knowdock::{AppState, Config, router};
use tokio::sync::Notify;

fn main() {
    let cfg = Config::from_env();
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        std::process::exit(knowdock::healthcheck::run(&cfg.addr));
    }

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio runtime");
    if let Err(e) = rt.block_on(run(cfg)) {
        tracing::error!("{e}");
        std::process::exit(1);
    }
}

async fn run(cfg: Config) -> Result<(), String> {
    if cfg.password.is_none() {
        tracing::warn!("KNOWDOCK_PASSWORD nicht gesetzt – Authentifizierung ist DEAKTIVIERT");
    }
    let addr = cfg.addr.clone();
    tracing::info!(data = %cfg.data_dir.display(), "starte knowdock");
    let state = AppState::init(cfg)?;
    let app = router(state);

    let listener = tokio::net::TcpListener::bind(&addr).await.map_err(|e| format!("bind {addr}: {e}"))?;
    tracing::info!("lausche auf http://{addr}");

    let stop = Arc::new(Notify::new());
    let stop2 = stop.clone();
    let server = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(
        async move {
            shutdown_signal().await;
            tracing::info!("fahre herunter");
            stop2.notify_one();
        },
    );
    // Offene SSE-Verbindungen würden den Graceful Shutdown ewig blockieren → Frist 3 s.
    tokio::select! {
        r = server => r.map_err(|e| e.to_string())?,
        _ = async { stop.notified().await; tokio::time::sleep(Duration::from_secs(3)).await } => {
            tracing::info!("shutdown-frist abgelaufen");
        }
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut s) => {
                s.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}
