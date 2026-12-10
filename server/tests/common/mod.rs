//! Gemeinsame Test-Helfer: echter Router gegen temporäre Datenbank, mehrere Benutzer.

#![allow(dead_code)]

use std::sync::Arc;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use knowdock::{AppState, Config, router};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

pub const ADMIN_PW: &str = "korrektes-pferd-batterie";
pub const USER_PW: &str = "zweites-pferd-batterie";

pub struct App {
    pub router: Router,
    pub state: AppState,
    pub cookie: Option<String>,
    pub token: Option<String>,
    pub dir: Arc<TempDir>,
}

pub struct Res {
    pub status: StatusCode,
    pub headers: axum::http::HeaderMap,
    pub bytes: Vec<u8>,
}

impl Res {
    pub fn json(&self) -> Value {
        serde_json::from_slice(&self.bytes).unwrap_or(Value::Null)
    }
    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.bytes).into_owned()
    }
    pub fn set_cookie(&self) -> Option<String> {
        self.headers.get(header::SET_COOKIE).map(|v| v.to_str().unwrap_or_default().to_string())
    }
}

/// Startet eine Instanz auf `dir` (ohne Benutzer).
pub fn open(dir: Arc<TempDir>, trust_proxy: bool) -> App {
    let cfg = Config {
        addr: "127.0.0.1:0".into(),
        data_dir: dir.path().to_path_buf(),
        secret: None,
        secure_cookie: false,
        trust_proxy,
    };
    let state = AppState::init(cfg).unwrap();
    App { router: router(state.clone()), state, cookie: None, token: None, dir }
}

/// Frische Instanz mit Admin-Konto und ohne Seiten.
pub async fn app() -> App {
    let mut a = open(Arc::new(tempfile::tempdir().unwrap()), false);
    let r = a.setup("admin@test.de", "Admin", ADMIN_PW).await;
    assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
    a.clear_pages();
    a
}

impl App {
    /// Dieselbe Instanz, aber ohne Anmeldung (weiterer Benutzer).
    pub fn anon(&self) -> App {
        App {
            router: self.router.clone(),
            state: self.state.clone(),
            cookie: None,
            token: None,
            dir: self.dir.clone(),
        }
    }

    pub fn clear_pages(&self) {
        self.state
            .db
            .blocking_write(|c| {
                c.execute_batch("DELETE FROM pages; DELETE FROM links;")?;
                Ok(())
            })
            .unwrap();
    }

    pub async fn send(&self, req: Request<Body>) -> Res {
        let res = self.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = res.into_body().collect().await.unwrap().to_bytes().to_vec();
        Res { status, headers, bytes }
    }

    /// Request mit Auth (Cookie oder Bearer) und CSRF-Header.
    pub fn req(&self, method: &str, uri: &str) -> axum::http::request::Builder {
        let mut b = Request::builder().method(method).uri(uri).header("X-Requested-With", "knowdock");
        if let Some(c) = &self.cookie {
            b = b.header(header::COOKIE, c);
        }
        if let Some(t) = &self.token {
            b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        b
    }

    pub async fn call(&self, method: &str, uri: &str, body: Option<Value>) -> Res {
        let b = self.req(method, uri);
        let req = match body {
            Some(v) => b.header(header::CONTENT_TYPE, "application/json").body(Body::from(v.to_string())),
            None => b.body(Body::empty()),
        }
        .unwrap();
        self.send(req).await
    }

    /// Request ohne die Standard-Header (für CSRF-Tests).
    pub async fn raw(&self, method: &str, uri: &str, headers: &[(&str, &str)], body: Option<&str>) -> Res {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(c) = &self.cookie {
            b = b.header(header::COOKIE, c);
        }
        if let Some(t) = &self.token {
            b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        for (k, v) in headers {
            b = b.header(*k, *v);
        }
        let req = match body {
            Some(s) => b.body(Body::from(s.to_string())),
            None => b.body(Body::empty()),
        }
        .unwrap();
        self.send(req).await
    }

    pub async fn setup(&mut self, email: &str, name: &str, password: &str) -> Res {
        let r = self
            .call("POST", "/api/setup", Some(json!({ "email": email, "name": name, "password": password })))
            .await;
        if let Some(c) = r.set_cookie() {
            self.cookie = Some(c.split(';').next().unwrap().to_string());
        }
        r
    }

    pub async fn login(&mut self, email: &str, password: &str) -> Res {
        let r = self.call("POST", "/api/login", Some(json!({ "email": email, "password": password }))).await;
        if let Some(c) = r.set_cookie() {
            self.cookie = Some(c.split(';').next().unwrap().to_string());
        }
        r
    }

    pub async fn create(&self, body: Value) -> Value {
        let r = self.call("POST", "/api/pages", Some(body)).await;
        assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
        r.json()
    }

    pub async fn tree(&self) -> Vec<Value> {
        let r = self.call("GET", "/api/tree", None).await;
        assert_eq!(r.status, StatusCode::OK, "{:?}", r.json());
        r.json()["pages"].as_array().unwrap().clone()
    }

    /// Titel der Kinder von `parent` in sortKey-Reihenfolge.
    pub async fn children(&self, parent: Option<&str>) -> Vec<String> {
        let mut kids: Vec<Value> =
            self.tree().await.into_iter().filter(|p| p["parentId"].as_str() == parent).collect();
        kids.sort_by(|a, b| a["sortKey"].as_str().cmp(&b["sortKey"].as_str()));
        kids.iter().map(|p| p["title"].as_str().unwrap().to_string()).collect()
    }

    /// Admin: Einladung anlegen.
    pub async fn invite(&self, email: Option<&str>) -> Value {
        let body = match email {
            Some(e) => json!({ "email": e }),
            None => json!({}),
        };
        let r = self.call("POST", "/api/admin/invites", Some(body)).await;
        assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
        r.json()
    }

    /// Einladung einlösen und als neuer Benutzer angemeldet sein.
    pub async fn register(&mut self, token: &str, email: &str, name: &str, password: &str) -> Res {
        let r = self
            .call(
                "POST",
                "/api/register",
                Some(json!({ "token": token, "email": email, "name": name, "password": password })),
            )
            .await;
        if let Some(c) = r.set_cookie() {
            self.cookie = Some(c.split(';').next().unwrap().to_string());
        }
        r
    }

    /// Zweiten Benutzer anlegen (als Admin) und angemeldet zurückgeben.
    pub async fn add_user(&self, email: &str) -> App {
        let inv = self.invite(Some(email)).await;
        let mut u = self.anon();
        let r = u.register(inv["token"].as_str().unwrap(), email, "Zweiter", USER_PW).await;
        assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
        u
    }

    pub fn me(&self) -> String {
        self.cookie.clone().unwrap_or_default()
    }
}

pub fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_string()
}

pub fn multipart(mime: &str, data: &[u8]) -> (String, Vec<u8>) {
    let boundary = "XkdBoundary";
    let mut body = Vec::new();
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"bild\"\r\nContent-Type: {mime}\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(data);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

pub async fn upload(a: &App, mime: &str, data: &[u8]) -> Res {
    let (ct, body) = multipart(mime, data);
    let req = a.req("POST", "/api/assets").header(header::CONTENT_TYPE, ct).body(Body::from(body)).unwrap();
    a.send(req).await
}

pub async fn up(a: &App, data: &[u8]) -> String {
    let r = upload(a, "image/png", data).await;
    assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
    r.json()["id"].as_str().unwrap().to_string()
}

/// JSON-RPC-Request an `/mcp`.
pub async fn mcp(a: &App, body: Value) -> Res {
    let req = a
        .req("POST", "/mcp")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::HOST, "localhost:8080")
        .body(Body::from(body.to_string()))
        .unwrap();
    a.send(req).await
}

pub fn rpc(id: u32, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

/// Text-Content eines Tool-Ergebnisses.
pub fn tool_text(v: &Value) -> String {
    v["result"]["content"][0]["text"].as_str().unwrap_or_default().to_string()
}
