//! Integrationstests: Konten, Login, 2FA, CSRF, Rate-Limits, API-Tokens, Admin.

mod common;

use std::sync::Arc;

use axum::http::StatusCode;
use common::{ADMIN_PW, USER_PW, app, id, open};
use knowdock::auth::totp::{STEP_MS, code_at};
use knowdock::crypto::unbase32;
use knowdock::db::now_ms;
use serde_json::json;

fn current_code(secret_b32: &str) -> String {
    let secret = unbase32(secret_b32).expect("base32");
    code_at(&secret, (now_ms() / STEP_MS) as u64)
}

/// Setzt den „zuletzt verwendeten Zeitschritt" zurück (sonst wäre ein Code innerhalb
/// desselben 30-s-Fensters nicht erneut gültig).
async fn forget_used_step(a: &common::App) {
    a.state
        .db
        .write(|c| {
            c.execute("UPDATE users SET totp_last_step = NULL", [])?;
            Ok(())
        })
        .await
        .unwrap();
}

#[tokio::test]
async fn setup_and_login_flow() {
    let mut a = open(Arc::new(tempfile::tempdir().unwrap()), false);
    // ohne Konto: kein Zugriff, aber /api/me verrät den Setup-Zustand
    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(a.call("GET", "/api/events", None).await.status, StatusCode::UNAUTHORIZED);

    // schwache Passwörter
    for pw in ["kurz", "passwort123", "1234567890"] {
        let r = a.call("POST", "/api/setup", Some(json!({ "email": "a@b.de", "name": "A", "password": pw }))).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "pw={pw}");
        assert_eq!(r.json()["error"], "weak_password");
    }
    let r = a
        .call("POST", "/api/setup", Some(json!({ "email": "keine-mail", "name": "A", "password": ADMIN_PW })))
        .await;
    assert_eq!(r.json()["error"], "invalid_email");

    let r = a.setup("Admin@Test.DE", "Admin", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::CREATED);
    let set_cookie = r.set_cookie().unwrap();
    assert!(set_cookie.starts_with("kd_session="));
    assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Strict") && set_cookie.contains("Path=/"));
    assert!(set_cookie.contains("Max-Age=2592000"));
    assert!(!set_cookie.contains("Secure"));
    assert_eq!(r.json()["email"], "admin@test.de", "E-Mail wird getrimmt + kleingeschrieben");
    assert_eq!(r.json()["isAdmin"], true);

    // zweites Setup → 409
    let mut b = a.anon();
    assert_eq!(b.setup("x@y.de", "X", ADMIN_PW).await.status, StatusCode::CONFLICT);

    // falsches Passwort / unbekannte E-Mail: gleicher Fehler
    let r = b.login("admin@test.de", "falsches-passwort").await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    assert_eq!(r.json()["error"], "invalid_credentials");
    let r = b.login("gibtsnicht@test.de", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    assert_eq!(r.json()["error"], "invalid_credentials");

    // erfolgreicher Login → neue Session-ID, die bisherige Session wird verworfen
    let old_cookie = a.cookie.clone();
    let r = a.login("admin@test.de", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["user"]["email"], "admin@test.de");
    assert_ne!(a.cookie, old_cookie);
    let mut c = a.anon();
    c.cookie = old_cookie;
    assert_eq!(c.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);

    // Login ohne vorhandene Session funktioniert genauso
    let mut b = a.anon();
    assert_eq!(b.login("admin@test.de", ADMIN_PW).await.status, StatusCode::OK);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    assert_eq!(b.call("POST", "/api/logout", None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_rate_limit_per_ip() {
    let a = open(Arc::new(tempfile::tempdir().unwrap()), false);
    for i in 0..10 {
        let r = a.call("POST", "/api/login", Some(json!({ "email": format!("u{i}@test.de"), "password": "x" }))).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED, "versuch {i}");
    }
    let r = a.call("POST", "/api/login", Some(json!({ "email": "u11@test.de", "password": "x" }))).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(r.json()["error"], "rate_limited");
}

#[tokio::test]
async fn login_rate_limit_per_email_and_proxy() {
    // mit Proxy-Vertrauen: letzte IP aus X-Forwarded-For zählt
    let a = open(Arc::new(tempfile::tempdir().unwrap()), true);
    let login = |xff: String, email: &str| {
        let a = &a;
        let body = json!({ "email": email, "password": "x" }).to_string();
        async move {
            a.raw("POST", "/api/login", &[("Content-Type", "application/json"), ("X-Forwarded-For", &xff)], Some(&body))
                .await
                .status
        }
    };
    // 10 Versuche pro E-Mail – verschiedene IPs, damit das IP-Limit nicht greift
    for i in 0..10 {
        assert_eq!(login(format!("10.0.{i}.1"), "same@test.de").await, StatusCode::UNAUTHORIZED);
    }
    assert_eq!(login("10.9.9.9".into(), "same@test.de").await, StatusCode::TOO_MANY_REQUESTS);
    // andere E-Mail von derselben IP ist noch frei
    assert_eq!(login("10.9.9.9".into(), "anders@test.de").await, StatusCode::UNAUTHORIZED);

    // ohne Proxy-Vertrauen: Header wird ignoriert → IP-Limit greift
    let b = open(Arc::new(tempfile::tempdir().unwrap()), false);
    for i in 0..10 {
        let body = json!({ "email": format!("v{i}@test.de"), "password": "x" }).to_string();
        let r = b.raw("POST", "/api/login", &[("Content-Type", "application/json"), ("X-Forwarded-For", &format!("10.0.0.{i}"))], Some(&body)).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    }
    let body = json!({ "email": "v10@test.de", "password": "x" }).to_string();
    let r = b.raw("POST", "/api/login", &[("Content-Type", "application/json"), ("X-Forwarded-For", "10.0.0.99")], Some(&body)).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn csrf_protection() {
    let a = app().await;
    // nicht-GET mit Cookie ohne X-Requested-With → 403
    let r = a.raw("POST", "/api/pages", &[("Content-Type", "application/json")], Some(&json!({ "title": "x" }).to_string())).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert_eq!(r.json()["error"], "csrf");
    // falscher Content-Type bei Body → 403
    let r = a
        .raw("POST", "/api/pages", &[("X-Requested-With", "knowdock"), ("Content-Type", "text/plain")], Some("{}"))
        .await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    // DELETE ohne Body: Header genügt
    let p = id(&a.create(json!({ "title": "X" })).await);
    let r = a.raw("DELETE", &format!("/api/pages/{p}"), &[("X-Requested-With", "knowdock")], None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    // GET braucht nichts
    assert_eq!(a.raw("GET", "/api/tree", &[], None).await.status, StatusCode::OK);
    // mit Header + JSON → ok
    let r = a
        .raw(
            "POST",
            "/api/pages",
            &[("X-Requested-With", "knowdock"), ("Content-Type", "application/json")],
            Some(&json!({ "title": "ok" }).to_string()),
        )
        .await;
    assert_eq!(r.status, StatusCode::CREATED);

    // Bearer-Requests brauchen kein CSRF
    let tok = a.call("POST", "/api/tokens", Some(json!({ "name": "t", "scope": "write" }))).await.json()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let mut b = a.anon();
    b.token = Some(tok);
    let r = b.raw("POST", "/api/pages", &[("Content-Type", "application/json")], Some(&json!({ "title": "b" }).to_string())).await;
    assert_eq!(r.status, StatusCode::CREATED);
}

#[tokio::test]
async fn register_with_invite() {
    let a = app().await;
    let inv = a.invite(Some("Neu@Test.de")).await;
    let token = inv["token"].as_str().unwrap().to_string();
    assert_eq!(inv["url"], format!("/invite/{token}"));
    assert!(inv["expires"].as_i64().unwrap() > now_ms());

    // Info-Endpunkt
    let r = a.call("GET", &format!("/api/invites/{token}"), None).await;
    assert_eq!(r.json(), json!({ "email": "neu@test.de", "valid": true }));
    assert_eq!(a.call("GET", "/api/invites/gibtsnicht", None).await.status, StatusCode::NOT_FOUND);

    // E-Mail muss passen
    let mut b = a.anon();
    let r = b.register(&token, "anders@test.de", "Anders", USER_PW).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["error"], "email_mismatch");

    // schwaches Passwort
    let r = b.register(&token, "neu@test.de", "Neu", "passwort123").await;
    assert_eq!(r.json()["error"], "weak_password");

    let r = b.register(&token, "neu@test.de", "Neu", USER_PW).await;
    assert_eq!(r.status, StatusCode::CREATED);
    assert_eq!(r.json()["isAdmin"], false);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::OK);

    // Einladung ist einmalig
    let mut c = a.anon();
    let r = c.register(&token, "neu2@test.de", "Neu2", USER_PW).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"], "invalid_invite");

    // Einladung ohne feste E-Mail; bereits vergebene Adresse → 409
    let inv2 = a.invite(None).await;
    let token2 = inv2["token"].as_str().unwrap().to_string();
    assert_eq!(a.call("GET", &format!("/api/invites/{token2}"), None).await.json()["email"], json!(null));
    let r = c.register(&token2, "neu@test.de", "Doppelt", USER_PW).await;
    assert_eq!(r.status, StatusCode::CONFLICT);
    assert_eq!(r.json()["error"], "email_taken");
    let r = c.register(&token2, "frei@test.de", "Frei", USER_PW).await;
    assert_eq!(r.status, StatusCode::CREATED);

    // Admin sieht Einladungen und kann sie löschen
    let inv3 = a.invite(Some("dritter@test.de")).await;
    let token3 = inv3["token"].as_str().unwrap().to_string();
    let list = a.call("GET", "/api/admin/invites", None).await.json();
    assert_eq!(list["invites"].as_array().unwrap().len(), 1);
    assert_eq!(list["invites"][0]["email"], "dritter@test.de");
    assert_eq!(a.call("DELETE", &format!("/api/admin/invites/{token3}"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(a.call("DELETE", &format!("/api/admin/invites/{token3}"), None).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn totp_flow() {
    let a = app().await;
    // Setup
    let r = a.call("POST", "/api/account/totp/setup", Some(json!({ "password": "falsch" }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let r = a.call("POST", "/api/account/totp/setup", Some(json!({ "password": ADMIN_PW }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let secret = r.json()["secret"].as_str().unwrap().to_string();
    let url = r.json()["otpauthUrl"].as_str().unwrap().to_string();
    assert!(url.starts_with("otpauth://totp/knowdock:admin%40test.de?secret="));
    assert!(url.contains("issuer=knowdock") && url.contains("digits=6") && url.contains("period=30"));
    assert!(a.call("GET", "/api/me", None).await.json()["user"]["totpEnabled"] == false, "noch nicht aktiv");

    // Enable mit falschem Code
    let r = a.call("POST", "/api/account/totp/enable", Some(json!({ "code": "000000" }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let r = a.call("POST", "/api/account/totp/enable", Some(json!({ "code": current_code(&secret) }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let codes: Vec<String> =
        r.json()["backupCodes"].as_array().unwrap().iter().map(|c| c.as_str().unwrap().to_string()).collect();
    assert_eq!(codes.len(), 10);
    assert!(a.call("GET", "/api/me", None).await.json()["user"]["totpEnabled"] == true);

    // Login: Ticket statt Session
    let mut b = a.anon();
    let r = b.login("admin@test.de", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["totpRequired"], true);
    let ticket = r.json()["ticket"].as_str().unwrap().to_string();
    assert!(b.cookie.is_none());

    // falscher Code
    let r = b.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": "000000" }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);

    // richtiger Code (der Schritt wurde beim Aktivieren verbraucht → zurücksetzen)
    forget_used_step(&a).await;
    let r = b.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": current_code(&secret) }))).await;
    assert_eq!(r.status, StatusCode::OK, "{:?}", r.json());
    assert_eq!(r.json()["user"]["totpEnabled"], true);
    b.cookie = r.set_cookie().map(|c| c.split(';').next().unwrap().to_string());
    assert!(b.cookie.is_some());
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    // Ticket ist verbraucht
    let r = b.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": current_code(&secret) }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);

    // kein Wiederverwenden desselben Codes
    forget_used_step(&a).await;
    let mut c = a.anon();
    let ticket = c.login("admin@test.de", ADMIN_PW).await.json()["ticket"].as_str().unwrap().to_string();
    let code = current_code(&secret);
    let r = c.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": code.clone() }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let mut d = a.anon();
    let ticket = d.login("admin@test.de", ADMIN_PW).await.json()["ticket"].as_str().unwrap().to_string();
    let r = d.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": code }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED, "gleicher Code darf nicht zweimal funktionieren");

    // Backup-Code: einmalig
    a.state.limiter.clear();
    let mut e = a.anon();
    let ticket = e.login("admin@test.de", ADMIN_PW).await.json()["ticket"].as_str().unwrap().to_string();
    let r = e.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": codes[0] }))).await;
    assert_eq!(r.status, StatusCode::OK, "backup-code login: {:?} code={}", r.json(), codes[0]);
    let mut f = a.anon();
    let ticket = f.login("admin@test.de", ADMIN_PW).await.json()["ticket"].as_str().unwrap().to_string();
    let r = f.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": codes[0] }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);

    // Deaktivieren
    forget_used_step(&a).await;
    let r = a.call("POST", "/api/account/totp/disable", Some(json!({ "password": ADMIN_PW, "code": "000000" }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    let r = a
        .call("POST", "/api/account/totp/disable", Some(json!({ "password": ADMIN_PW, "code": current_code(&secret) })))
        .await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert!(a.call("GET", "/api/me", None).await.json()["user"]["totpEnabled"] == false);
    let mut g = a.anon();
    let r = g.login("admin@test.de", ADMIN_PW).await;
    assert_eq!(r.json()["user"]["email"], "admin@test.de", "login ohne 2FA wieder möglich");
}

#[tokio::test]
async fn totp_ticket_expires_after_failed_attempts() {
    let a = app().await;
    let secret = a.call("POST", "/api/account/totp/setup", Some(json!({ "password": ADMIN_PW }))).await.json()["secret"]
        .as_str()
        .unwrap()
        .to_string();
    a.call("POST", "/api/account/totp/enable", Some(json!({ "code": current_code(&secret) }))).await;
    let mut b = a.anon();
    let ticket = b.login("admin@test.de", ADMIN_PW).await.json()["ticket"].as_str().unwrap().to_string();
    for _ in 0..5 {
        let r = b.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": "111111" }))).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    }
    // Ticket ist jetzt verfallen – auch der richtige Code hilft nicht mehr
    forget_used_step(&a).await;
    let r = b.call("POST", "/api/login/totp", Some(json!({ "ticket": ticket, "code": current_code(&secret) }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn password_change_ends_other_sessions() {
    let a = app().await;
    let mut b = a.anon();
    assert_eq!(b.login("admin@test.de", ADMIN_PW).await.status, StatusCode::OK);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::OK);

    // falsches aktuelles Passwort
    let r = a.call("POST", "/api/account/password", Some(json!({ "current": "falsch", "next": USER_PW }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    // schwaches neues Passwort
    let r = a.call("POST", "/api/account/password", Some(json!({ "current": ADMIN_PW, "next": "passwort123" }))).await;
    assert_eq!(r.json()["error"], "weak_password");

    let r = a.call("POST", "/api/account/password", Some(json!({ "current": ADMIN_PW, "next": USER_PW }))).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    // eigene Session bleibt, fremde ist weg
    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    // altes Passwort abgelehnt, neues funktioniert
    let mut c = a.anon();
    assert_eq!(c.login("admin@test.de", ADMIN_PW).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(c.login("admin@test.de", USER_PW).await.status, StatusCode::OK);
}

#[tokio::test]
async fn account_name_update() {
    let a = app().await;
    let r = a.call("PATCH", "/api/account", Some(json!({ "name": "  Neuer Name  " }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["name"], "Neuer Name");
    let r = a.call("PATCH", "/api/account", Some(json!({ "name": "" }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = a.call("PATCH", "/api/account", Some(json!({ "name": "x".repeat(101) }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn api_tokens() {
    let a = app().await;
    let r = a.call("POST", "/api/tokens", Some(json!({ "name": "lesen", "scope": "read" }))).await;
    assert_eq!(r.status, StatusCode::CREATED);
    let read_token = r.json()["token"].as_str().unwrap().to_string();
    let read_id = id(&r.json());
    assert!(read_token.starts_with("kd_") && read_token.len() > 40);
    assert_eq!(r.json()["scope"], "read");
    assert!(r.json().get("lastUsed").is_none(), "Klartext nur einmal, lastUsed kommt aus der Liste");

    let r = a.call("POST", "/api/tokens", Some(json!({ "name": "schreiben", "scope": "write" }))).await;
    let write_token = r.json()["token"].as_str().unwrap().to_string();
    let r = a.call("POST", "/api/tokens", Some(json!({ "name": "x", "scope": "admin" }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    let list = a.call("GET", "/api/tokens", None).await.json();
    assert_eq!(list["tokens"].as_array().unwrap().len(), 2);
    assert!(list["tokens"].as_array().unwrap().iter().all(|t| t["lastUsed"].is_null()));

    // Lese-Token: GET ok, Schreiben 403
    let mut b = a.anon();
    b.token = Some(read_token.clone());
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    let r = b.call("POST", "/api/pages", Some(json!({ "title": "x" }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert_eq!(r.json()["error"], "insufficient_scope");
    assert_eq!(b.call("DELETE", "/api/pages/x", None).await.status, StatusCode::FORBIDDEN);

    // Konto-/Admin-/Token-Endpunkte sind für Bearer gesperrt
    let r = b.call("PATCH", "/api/account", Some(json!({ "name": "X" }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    assert_eq!(b.call("GET", "/api/tokens", None).await.status, StatusCode::FORBIDDEN);
    assert_eq!(b.call("GET", "/api/admin/users", None).await.status, StatusCode::FORBIDDEN);
    assert_eq!(b.call("POST", "/api/logout", None).await.status, StatusCode::FORBIDDEN);

    // Schreib-Token darf schreiben
    let mut c = a.anon();
    c.token = Some(write_token);
    assert_eq!(c.call("POST", "/api/pages", Some(json!({ "title": "vom Token" }))).await.status, StatusCode::CREATED);

    // lastUsed wird gesetzt
    let list = a.call("GET", "/api/tokens", None).await.json();
    assert!(list["tokens"].as_array().unwrap().iter().any(|t| t["lastUsed"].as_i64().is_some()));

    // ungültiges Token
    let mut d = a.anon();
    d.token = Some("kd_gibtsnicht".into());
    assert_eq!(d.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);

    // Widerrufen
    assert_eq!(a.call("DELETE", &format!("/api/tokens/{read_id}"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(a.call("DELETE", &format!("/api/tokens/{read_id}"), None).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn admin_users_reset_and_delete() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let b_page = id(&b.create(json!({ "title": "B-Seite" })).await);
    let a_page = id(&a.create(json!({ "title": "A-Seite" })).await);
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    let aid = a.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();

    // Nicht-Admins haben keinen Zugriff
    assert_eq!(b.call("GET", "/api/admin/users", None).await.status, StatusCode::FORBIDDEN);
    assert_eq!(b.call("POST", "/api/admin/invites", Some(json!({}))).await.status, StatusCode::FORBIDDEN);
    assert_eq!(b.call("DELETE", &format!("/api/admin/users/{aid}"), None).await.status, StatusCode::FORBIDDEN);

    let users = a.call("GET", "/api/admin/users", None).await.json();
    assert_eq!(users["users"].as_array().unwrap().len(), 2);
    assert!(
        users["users"].as_array().unwrap().iter().any(|u| u["email"] == "b@test.de" && u["isAdmin"] == false)
    );

    // Reset-Link: Passwort neu setzen, Sessions beenden
    let r = a.call("POST", &format!("/api/admin/users/{bid}/reset"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    let url = r.json()["url"].as_str().unwrap().to_string();
    let token = url.strip_prefix("/reset/").unwrap().to_string();
    assert_eq!(a.call("POST", "/api/admin/users/gibtsnicht/reset", None).await.status, StatusCode::NOT_FOUND);

    let anon = a.anon();
    let r = anon.call("POST", "/api/reset", Some(json!({ "token": token, "password": "ganz-neues-passwort" }))).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    // Sessions von b sind beendet, altes Passwort gilt nicht mehr
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    let mut b2 = a.anon();
    assert_eq!(b2.login("b@test.de", USER_PW).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(b2.login("b@test.de", "ganz-neues-passwort").await.status, StatusCode::OK);
    // Link ist einmalig
    let r = anon.call("POST", "/api/reset", Some(json!({ "token": token, "password": "noch-ein-passwort" }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["error"], "invalid_token");

    // sich selbst löschen geht nicht
    assert_eq!(a.call("DELETE", &format!("/api/admin/users/{aid}"), None).await.status, StatusCode::BAD_REQUEST);

    // Benutzer löschen: Seiten weg, Login unmöglich
    let r = a.call("DELETE", &format!("/api/admin/users/{bid}"), None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    assert!(a.tree().await.iter().all(|p| p["id"] != b_page.as_str()));
    assert!(a.tree().await.iter().any(|p| p["id"] == a_page.as_str()));
    assert_eq!(a.call("GET", &format!("/api/pages/{b_page}"), None).await.status, StatusCode::NOT_FOUND);
    let mut b3 = a.anon();
    assert_eq!(b3.login("b@test.de", "ganz-neues-passwort").await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(a.call("DELETE", &format!("/api/admin/users/{bid}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(a.call("GET", "/api/admin/users", None).await.json()["users"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn reset_link_disables_totp() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    let secret = b.call("POST", "/api/account/totp/setup", Some(json!({ "password": USER_PW }))).await.json()["secret"]
        .as_str()
        .unwrap()
        .to_string();
    let r = b.call("POST", "/api/account/totp/enable", Some(json!({ "code": current_code(&secret) }))).await;
    assert_eq!(r.status, StatusCode::OK);

    let token = a
        .call("POST", &format!("/api/admin/users/{bid}/reset"), None)
        .await
        .json()["url"]
        .as_str()
        .unwrap()
        .strip_prefix("/reset/")
        .unwrap()
        .to_string();
    let anon = a.anon();
    assert_eq!(
        anon.call("POST", "/api/reset", Some(json!({ "token": token, "password": "ganz-neues-passwort" }))).await.status,
        StatusCode::NO_CONTENT
    );
    let mut c = a.anon();
    let r = c.login("b@test.de", "ganz-neues-passwort").await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["user"]["totpEnabled"], false, "2FA wurde deaktiviert");
}

#[tokio::test]
async fn deleting_user_invalidates_sessions_and_tokens() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    let token = b
        .call("POST", "/api/tokens", Some(json!({ "name": "t", "scope": "write" })))
        .await
        .json()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let mut t = a.anon();
    t.token = Some(token);
    assert_eq!(t.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::OK);

    assert_eq!(a.call("DELETE", &format!("/api/admin/users/{bid}"), None).await.status, StatusCode::NO_CONTENT);
    // keine verwaisten Zugangsdaten
    assert_eq!(t.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(b.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(mcp_ping(&t).await.status, StatusCode::UNAUTHORIZED);
}

async fn mcp_ping(a: &common::App) -> common::Res {
    a.call("POST", "/mcp", Some(json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }))).await
}

#[tokio::test]
async fn reset_revokes_api_tokens() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    let token = b
        .call("POST", "/api/tokens", Some(json!({ "name": "t", "scope": "write" })))
        .await
        .json()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let mut t = a.anon();
    t.token = Some(token);
    assert_eq!(t.call("GET", "/api/tree", None).await.status, StatusCode::OK);

    let url = a.call("POST", &format!("/api/admin/users/{bid}/reset"), None).await.json()["url"]
        .as_str()
        .unwrap()
        .to_string();
    let token = url.strip_prefix("/reset/").unwrap().to_string();
    let anon = a.anon();
    let r = anon.call("POST", "/api/reset", Some(json!({ "token": token, "password": "ganz-neues-passwort" }))).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    // Ein Reset ist die Reaktion auf ein kompromittiertes Konto → API-Tokens müssen mit sterben
    assert_eq!(t.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn setup_rate_limited() {
    let a = open(Arc::new(tempfile::tempdir().unwrap()), false);
    for i in 0..10 {
        let r = a
            .call("POST", "/api/setup", Some(json!({ "email": format!("s{i}@test.de"), "name": "S", "password": ADMIN_PW })))
            .await;
        assert_ne!(r.status, StatusCode::TOO_MANY_REQUESTS, "versuch {i}");
    }
    let r = a.call("POST", "/api/setup", Some(json!({ "email": "s11@test.de", "name": "S", "password": ADMIN_PW }))).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
}
