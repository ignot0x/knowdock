//! Migration: eine bestehende v1-Datenbank (Single-User) wird auf v2 (Mehrbenutzer) gehoben.

mod common;

use std::path::Path;
use std::sync::Arc;

use axum::http::StatusCode;
use common::ADMIN_PW;
use knowdock::Config;
use rusqlite::Connection;

/// Legt eine Datenbank im Zustand von v1 an (Schema + Daten, keine Benutzer).
fn create_v1_db(path: &Path) {
    let mut c = Connection::open(path).unwrap();
    for (i, sql) in knowdock::db::MIGRATIONS.iter().take(2).enumerate() {
        let tx = c.transaction().unwrap();
        tx.execute_batch(sql).unwrap();
        tx.pragma_update(None, "user_version", (i + 1) as i64).unwrap();
        tx.commit().unwrap();
    }
    c.execute_batch(
        "INSERT INTO pages (id, parent_id, title, title_norm, icon, content, sort_key, rev, created, updated) \
             VALUES ('01900000-0000-7000-8000-000000000001', NULL, 'Alt', 'alt', NULL, 'alter Inhalt', 'a0', 3, 1, 2), \
                    ('01900000-0000-7000-8000-000000000002', '01900000-0000-7000-8000-000000000001', 'Kind', 'kind', \
                     NULL, 'siehe [[Alt]]', 'a0', 1, 1, 2); \
         INSERT INTO links (src, dst_title, dst) VALUES \
             ('01900000-0000-7000-8000-000000000002', 'alt', '01900000-0000-7000-8000-000000000001'); \
         INSERT INTO sessions (token, expires, fp) VALUES ('altes-token', 99999999999999, 'abc'); \
         INSERT INTO assets (id, mime, size, created) VALUES ('01900000-0000-7000-8000-0000000000a1', 'image/png', 3, 1); \
         INSERT INTO meta (key, value) VALUES ('salt', 'x'), ('seeded', '1');",
    )
    .unwrap();
}

#[tokio::test]
async fn v1_database_is_migrated_and_adopted() {
    let dir = tempfile::tempdir().unwrap();
    create_v1_db(&dir.path().join("knowdock.db"));

    let cfg = Config {
        addr: "127.0.0.1:0".into(),
        data_dir: dir.path().to_path_buf(),
        secret: None,
        secure_cookie: false,
        trust_proxy: false,
    };
    let state = knowdock::AppState::init(cfg).unwrap();
    let mut a = common::App {
        router: knowdock::router(state.clone()),
        state,
        cookie: None,
        token: None,
        dir: Arc::new(dir),
    };

    // Die alten Single-User-Sessions sind weg, die Seiten noch da (ohne Besitzer).
    let (sessions, pages, owner): (i64, i64, Option<String>) = a
        .state
        .db
        .blocking_write(|c| {
            let sessions = c.query_row("SELECT COUNT(*) FROM sessions", [], |r| r.get(0))?;
            let pages = c.query_row("SELECT COUNT(*) FROM pages", [], |r| r.get(0))?;
            let owner =
                c.query_row("SELECT owner_id FROM pages WHERE id = '01900000-0000-7000-8000-000000000001'", [], |r| {
                    r.get(0)
                })?;
            Ok((sessions, pages, owner))
        })
        .unwrap();
    assert_eq!(sessions, 0, "alte Sessions werden verworfen");
    assert_eq!(pages, 2);
    assert_eq!(owner, None, "vor dem Setup gehört niemandem etwas");

    // ohne Konto: kein Zugriff
    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);

    // Setup: der erste Admin übernimmt die alten Seiten, keine neuen Startseiten
    let r = a.setup("admin@test.de", "Admin", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::CREATED);
    let tree = a.tree().await;
    assert_eq!(tree.len(), 2);
    assert!(tree.iter().all(|p| p["role"] == "owner" && p["ownerId"] == r.json()["id"]));
    assert_eq!(a.children(None).await, ["Alt"]);
    assert_eq!(a.children(Some("01900000-0000-7000-8000-000000000001")).await, ["Kind"]);

    // Inhalte, Suche, Backlinks und Assets funktionieren weiter
    let page = a.call("GET", "/api/pages/01900000-0000-7000-8000-000000000001", None).await.json();
    assert_eq!(page["content"], "alter Inhalt");
    assert_eq!(page["rev"], 3);
    let hits = a.call("GET", "/api/search?q=inhalt", None).await.json();
    assert_eq!(hits["results"].as_array().unwrap().len(), 1);
    let bl = a.call("GET", "/api/pages/01900000-0000-7000-8000-000000000001/backlinks", None).await.json();
    assert_eq!(bl["pages"].as_array().unwrap().len(), 1);

    // der alte Salt-Eintrag ist entfernt
    let salt: i64 = a
        .state
        .db
        .blocking_write(|c| Ok(c.query_row("SELECT COUNT(*) FROM meta WHERE key = 'salt'", [], |r| r.get(0))?))
        .unwrap();
    assert_eq!(salt, 0);
}

#[tokio::test]
async fn fresh_database_has_all_tables() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config {
        addr: "127.0.0.1:0".into(),
        data_dir: dir.path().to_path_buf(),
        secret: None,
        secure_cookie: false,
        trust_proxy: false,
    };
    let state = knowdock::AppState::init(cfg).unwrap();
    let names: Vec<String> = state
        .db
        .blocking_write(|c| {
            let mut stmt = c.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")?;
            let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
        .unwrap();
    for t in [
        "api_tokens",
        "assets",
        "invites",
        "links",
        "login_tickets",
        "meta",
        "pages",
        "password_resets",
        "sessions",
        "shares",
        "totp_backup_codes",
        "users",
    ] {
        assert!(names.iter().any(|n| n == t), "Tabelle {t} fehlt");
    }
    // Schema-Version
    let version: i64 = state.db.blocking_write(|c| Ok(c.query_row("PRAGMA user_version", [], |r| r.get(0))?)).unwrap();
    assert_eq!(version as usize, knowdock::db::MIGRATIONS.len());
    // Server-Schlüssel wurde erzeugt
    assert!(dir.path().join("secret.key").exists());
}
