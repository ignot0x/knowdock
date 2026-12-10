//! Integrationstests: echter Router gegen temporäre Datenbank.

use std::io::Read;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use http_body_util::BodyExt;
use knowdock::{AppState, Config, router};
use serde_json::{Value, json};
use tempfile::TempDir;
use tower::ServiceExt;

struct App {
    router: Router,
    cookie: Option<String>,
    _dir: TempDir,
}

struct Res {
    status: StatusCode,
    headers: axum::http::HeaderMap,
    bytes: Vec<u8>,
}

impl Res {
    fn json(&self) -> Value {
        serde_json::from_slice(&self.bytes).unwrap_or(Value::Null)
    }
}

fn app(password: Option<&str>) -> App {
    let dir = tempfile::tempdir().unwrap();
    let cfg = Config {
        addr: "127.0.0.1:0".into(),
        data_dir: dir.path().to_path_buf(),
        password: password.map(str::to_owned),
        secure_cookie: false,
    };
    let state = AppState::init(cfg).unwrap();
    App { router: router(state), cookie: None, _dir: dir }
}

impl App {
    async fn send(&self, req: Request<Body>) -> Res {
        let res = self.router.clone().oneshot(req).await.unwrap();
        let status = res.status();
        let headers = res.headers().clone();
        let bytes = res.into_body().collect().await.unwrap().to_bytes().to_vec();
        Res { status, headers, bytes }
    }

    fn req(&self, method: &str, uri: &str) -> axum::http::request::Builder {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(c) = &self.cookie {
            b = b.header(header::COOKIE, c);
        }
        b
    }

    async fn call(&self, method: &str, uri: &str, body: Option<Value>) -> Res {
        let b = self.req(method, uri);
        let req = match body {
            Some(v) => b.header(header::CONTENT_TYPE, "application/json").body(Body::from(v.to_string())),
            None => b.body(Body::empty()),
        }
        .unwrap();
        self.send(req).await
    }

    async fn create(&self, body: Value) -> Value {
        let r = self.call("POST", "/api/pages", Some(body)).await;
        assert_eq!(r.status, StatusCode::CREATED, "{:?}", r.json());
        r.json()
    }

    async fn tree(&self) -> Vec<Value> {
        let r = self.call("GET", "/api/tree", None).await;
        assert_eq!(r.status, StatusCode::OK);
        r.json()["pages"].as_array().unwrap().clone()
    }

    /// Titel der Kinder von `parent` in sortKey-Reihenfolge.
    async fn children(&self, parent: Option<&str>) -> Vec<String> {
        let mut kids: Vec<Value> = self.tree().await.into_iter().filter(|p| p["parentId"].as_str() == parent).collect();
        kids.sort_by(|a, b| a["sortKey"].as_str().cmp(&b["sortKey"].as_str()));
        kids.iter().map(|p| p["title"].as_str().unwrap().to_string()).collect()
    }
}

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn health_and_auth_disabled() {
    let a = app(None);
    let r = a.call("GET", "/api/health", None).await;
    assert_eq!(r.json(), json!({ "ok": true }));
    let r = a.call("GET", "/api/me", None).await;
    assert_eq!(r.json()["auth"], json!(false));
    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    assert_eq!(a.call("POST", "/api/login", Some(json!({ "password": "x" }))).await.status, StatusCode::NO_CONTENT);
    let r = a.call("GET", "/api/nope", None).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    assert_eq!(r.json()["error"], "not_found");
}

#[tokio::test]
async fn auth_enabled_flow() {
    let mut a = app(Some("geheim"));
    assert_eq!(a.call("GET", "/api/health", None).await.status, StatusCode::OK);
    let r = a.call("GET", "/api/tree", None).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    assert_eq!(r.json()["error"], "unauthorized");
    assert_eq!(a.call("GET", "/api/events", None).await.status, StatusCode::UNAUTHORIZED);
    assert_eq!(a.call("GET", "/api/me", None).await.json(), json!({ "auth": true, "loggedIn": false }));

    let r = a.call("POST", "/api/login", Some(json!({ "password": "falsch" }))).await;
    assert_eq!(r.status, StatusCode::UNAUTHORIZED);

    let r = a.call("POST", "/api/login", Some(json!({ "password": "geheim" }))).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let set_cookie = r.headers.get(header::SET_COOKIE).unwrap().to_str().unwrap().to_string();
    assert!(set_cookie.starts_with("kd_session="));
    assert!(set_cookie.contains("HttpOnly") && set_cookie.contains("SameSite=Strict") && set_cookie.contains("Path=/"));
    assert!(set_cookie.contains("Max-Age=2592000"));
    assert!(!set_cookie.contains("Secure"));
    a.cookie = Some(set_cookie.split(';').next().unwrap().to_string());

    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::OK);
    assert_eq!(a.call("GET", "/api/me", None).await.json(), json!({ "auth": true, "loggedIn": true }));
    assert_eq!(a.call("POST", "/api/logout", None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(a.call("GET", "/api/tree", None).await.status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn login_rate_limit() {
    let a = app(Some("pw"));
    for _ in 0..10 {
        let r = a.call("POST", "/api/login", Some(json!({ "password": "nein" }))).await;
        assert_eq!(r.status, StatusCode::UNAUTHORIZED);
    }
    let r = a.call("POST", "/api/login", Some(json!({ "password": "pw" }))).await;
    assert_eq!(r.status, StatusCode::TOO_MANY_REQUESTS);
}

#[tokio::test]
async fn crud_and_conflict() {
    let a = app(None);
    let p = a.create(json!({ "title": "Erste", "content": "# Hallo", "icon": "📄" })).await;
    assert_eq!(p["title"], "Erste");
    assert_eq!(p["rev"], 1);
    assert_eq!(p["parentId"], Value::Null);
    assert_eq!(p["hasChildren"], false);
    assert!(p["created"].as_i64().unwrap() > 0);
    let pid = id(&p);

    let r = a.call("GET", &format!("/api/pages/{pid}"), None).await;
    assert_eq!(r.json()["content"], "# Hallo");

    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "rev": 1, "content": "neu" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let up = r.json();
    assert_eq!(up["rev"], 2);
    assert_eq!(up["content"], "neu");
    assert_eq!(up["title"], "Erste");
    assert_eq!(up["icon"], "📄");

    // veralteter rev → 409 mit aktueller Seite
    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "rev": 1, "title": "x" }))).await;
    assert_eq!(r.status, StatusCode::CONFLICT);
    let body = r.json();
    assert_eq!(body["error"], "conflict");
    assert_eq!(body["page"]["rev"], 2);
    assert_eq!(body["page"]["content"], "neu");

    // icon: null entfernt
    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "rev": 2, "icon": null }))).await;
    assert_eq!(r.json()["icon"], Value::Null);

    // Kinder + afterId
    let c1 = a.create(json!({ "parentId": pid, "title": "K1" })).await;
    let _c3 = a.create(json!({ "parentId": pid, "title": "K3" })).await;
    a.create(json!({ "parentId": pid, "title": "K2", "afterId": id(&c1) })).await;
    a.create(json!({ "parentId": pid, "title": "K4", "afterId": null })).await;
    assert_eq!(a.children(Some(&pid)).await, ["K1", "K2", "K3", "K4"]);
    let tree = a.tree().await;
    assert!(tree.iter().any(|p| p["id"] == pid.as_str() && p["hasChildren"] == true));

    // Fehlerfälle
    assert_eq!(a.call("GET", "/api/pages/unbekannt", None).await.status, StatusCode::NOT_FOUND);
    let r = a.call("POST", "/api/pages", Some(json!({ "parentId": "gibtsnicht" }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    let r = a.call("PUT", &format!("/api/pages/{pid}"), Some(json!({ "title": "ohne rev" }))).await;
    assert!(r.status.is_client_error());
    assert_eq!(r.json()["error"], "bad_request");
}

#[tokio::test]
async fn move_and_cycles() {
    let a = app(None);
    let pa = id(&a.create(json!({ "title": "A" })).await);
    let pb = id(&a.create(json!({ "title": "B" })).await);
    let pc = id(&a.create(json!({ "title": "C" })).await);
    let a1 = id(&a.create(json!({ "parentId": pa, "title": "A1" })).await);
    let a11 = id(&a.create(json!({ "parentId": a1, "title": "A11" })).await);

    // Zyklen
    for target in [&pa, &a1, &a11] {
        let r = a.call("POST", &format!("/api/pages/{pa}/move"), Some(json!({ "parentId": target }))).await;
        assert_eq!(r.status, StatusCode::BAD_REQUEST, "move A -> {target}");
    }

    // C vor A
    let r = a.call("POST", &format!("/api/pages/{pc}/move"), Some(json!({ "parentId": null, "beforeId": pa }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["id"], pc.as_str());
    assert!(r.json().get("content").is_none());
    assert_eq!(a.children(None).await, ["C", "A", "B"]);

    // C hinter A
    a.call("POST", &format!("/api/pages/{pc}/move"), Some(json!({ "parentId": null, "afterId": pa }))).await;
    assert_eq!(a.children(None).await, ["A", "C", "B"]);

    // zwischen afterId und beforeId
    a.call("POST", &format!("/api/pages/{pb}/move"), Some(json!({ "parentId": null, "afterId": pa, "beforeId": pc })))
        .await;
    assert_eq!(a.children(None).await, ["A", "B", "C"]);

    // B in A hinein (ans Ende), dann vor A1
    let r = a.call("POST", &format!("/api/pages/{pb}/move"), Some(json!({ "parentId": pa }))).await;
    assert_eq!(r.json()["parentId"], pa.as_str());
    assert_eq!(a.children(Some(&pa)).await, ["A1", "B"]);
    a.call("POST", &format!("/api/pages/{pb}/move"), Some(json!({ "parentId": pa, "beforeId": a1 }))).await;
    assert_eq!(a.children(Some(&pa)).await, ["B", "A1"]);

    // Nachbar unter falschem Parent → 400
    let r = a.call("POST", &format!("/api/pages/{pc}/move"), Some(json!({ "parentId": null, "afterId": a1 }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    // A11 nach Root: A1 hat danach keine Kinder mehr
    a.call("POST", &format!("/api/pages/{a11}/move"), Some(json!({ "parentId": null }))).await;
    let tree = a.tree().await;
    assert!(tree.iter().any(|p| p["id"] == a1.as_str() && p["hasChildren"] == false));
    assert_eq!(a.children(None).await, ["A", "C", "A11"]);
}

#[tokio::test]
async fn delete_restore_purge() {
    let a = app(None);
    let pa = id(&a.create(json!({ "title": "A" })).await);
    let a1 = id(&a.create(json!({ "parentId": pa, "title": "A1" })).await);
    let a2 = id(&a.create(json!({ "parentId": pa, "title": "A2" })).await);
    let a21 = id(&a.create(json!({ "parentId": a2, "title": "A21" })).await);

    // A2 einzeln löschen, dann A
    assert_eq!(a.call("DELETE", &format!("/api/pages/{a2}"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(a.children(Some(&pa)).await, ["A1"]);
    assert_eq!(a.call("DELETE", &format!("/api/pages/{pa}"), None).await.status, StatusCode::NO_CONTENT);
    assert!(a.tree().await.is_empty());
    assert_eq!(a.call("GET", &format!("/api/pages/{a1}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(a.call("DELETE", &format!("/api/pages/{pa}"), None).await.status, StatusCode::NOT_FOUND);

    let trash = a.call("GET", "/api/trash", None).await.json();
    let mut titles: Vec<&str> =
        trash["pages"].as_array().unwrap().iter().map(|p| p["title"].as_str().unwrap()).collect();
    titles.sort();
    assert_eq!(titles, ["A", "A2"]);

    // A2 wiederherstellen: Parent A ist gelöscht → Root, A21 kommt mit
    let r = a.call("POST", &format!("/api/pages/{a2}/restore"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["parentId"], Value::Null);
    assert_eq!(a.children(None).await, ["A2"]);
    assert_eq!(a.children(Some(&a2)).await, ["A21"]);

    // A wiederherstellen: A1 kommt mit, A2 bleibt in Root
    let r = a.call("POST", &format!("/api/pages/{pa}/restore"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(a.children(Some(&pa)).await, ["A1"]);
    assert_eq!(a.call("POST", &format!("/api/pages/{pa}/restore"), None).await.status, StatusCode::NOT_FOUND);

    // Purge nur aus dem Papierkorb
    assert_eq!(a.call("DELETE", &format!("/api/pages/{a2}/purge"), None).await.status, StatusCode::BAD_REQUEST);
    a.call("DELETE", &format!("/api/pages/{a2}"), None).await;
    assert_eq!(a.call("DELETE", &format!("/api/pages/{a2}/purge"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(a.call("POST", &format!("/api/pages/{a21}/restore"), None).await.status, StatusCode::NOT_FOUND);
    assert!(a.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().is_empty());
    assert_eq!(a.children(None).await, ["A"]);
}

#[tokio::test]
async fn search_prefix_and_escaping() {
    let a = app(None);
    a.create(json!({ "title": "Hunde", "content": "Das Hundefutter ist alle. Noch mehr Text hier." })).await;
    a.create(json!({ "title": "Katzen", "content": "Nichts über Hunde." })).await;
    let deleted = id(&a.create(json!({ "title": "Gelöscht", "content": "Hundehütte" })).await);
    a.call("DELETE", &format!("/api/pages/{deleted}"), None).await;

    let r = a.call("GET", "/api/search?q=hundef", None).await;
    let res = r.json()["results"].as_array().unwrap().clone();
    assert_eq!(res.len(), 1);
    assert_eq!(res[0]["title"], "Hunde");
    let snip = res[0]["snippet"].as_str().unwrap();
    assert!(snip.contains("\u{1}Hundefutter\u{2}"), "{snip:?}");

    let r = a.call("GET", "/api/search?q=hund&limit=1", None).await;
    let res = r.json()["results"].as_array().unwrap().clone();
    assert_eq!(res.len(), 1);
    assert_eq!(res[0]["title"], "Hunde"); // Titeltreffer gewichtet

    // Diakritika
    let r = a.call("GET", "/api/search?q=uber", None).await;
    assert_eq!(r.json()["results"].as_array().unwrap().len(), 1);

    for q in ["%22", "%22(*)%22", "AND", "NEAR(", "-x", "a%22b", "%20", "*", "x:y", "{}^"] {
        let r = a.call("GET", &format!("/api/search?q={q}"), None).await;
        assert_eq!(r.status, StatusCode::OK, "q={q}");
        assert!(r.json()["results"].is_array());
    }
    assert_eq!(a.call("GET", "/api/search", None).await.json(), json!({ "results": [] }));
}

#[tokio::test]
async fn backlinks_and_graph() {
    let a = app(None);
    // Link auf noch nicht existierende Seite
    let src = a.create(json!({ "title": "Quelle", "content": "Siehe [[ziel|das Ziel]] und `[[Code]]`." })).await;
    let src_id = id(&src);
    let ziel = id(&a.create(json!({ "title": "Ziel" })).await);
    let code = id(&a.create(json!({ "title": "Code" })).await);

    let r = a.call("GET", &format!("/api/pages/{ziel}/backlinks"), None).await;
    let pages = r.json()["pages"].as_array().unwrap().clone();
    assert_eq!(pages.len(), 1);
    assert_eq!(pages[0]["id"], src_id.as_str());
    assert!(pages[0]["snippet"].as_str().unwrap().contains("\u{1}[[ziel|das Ziel]]\u{2}"));
    let r = a.call("GET", &format!("/api/pages/{code}/backlinks"), None).await;
    assert!(r.json()["pages"].as_array().unwrap().is_empty());

    let g = a.call("GET", "/api/graph", None).await.json();
    assert_eq!(g["nodes"].as_array().unwrap().len(), 3);
    assert!(g["edges"].as_array().unwrap().contains(&json!({ "src": src_id, "dst": ziel, "kind": "link" })));

    // Umbenennen löst den Link
    let r = a.call("PUT", &format!("/api/pages/{ziel}"), Some(json!({ "rev": 1, "title": "Anders" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let r = a.call("GET", &format!("/api/pages/{ziel}/backlinks"), None).await;
    assert!(r.json()["pages"].as_array().unwrap().is_empty());

    // Neue Seite mit passendem Titel übernimmt; Kindkante im Graph
    let ziel2 = id(&a.create(json!({ "title": "ZIEL", "parentId": ziel })).await);
    let r = a.call("GET", &format!("/api/pages/{ziel2}/backlinks"), None).await;
    assert_eq!(r.json()["pages"].as_array().unwrap().len(), 1);
    let g = a.call("GET", "/api/graph", None).await.json();
    assert!(g["edges"].as_array().unwrap().contains(&json!({ "src": ziel, "dst": ziel2, "kind": "child" })));

    // Quelle löschen → keine Backlinks mehr
    a.call("DELETE", &format!("/api/pages/{src_id}"), None).await;
    let r = a.call("GET", &format!("/api/pages/{ziel2}/backlinks"), None).await;
    assert!(r.json()["pages"].as_array().unwrap().is_empty());
}

fn multipart(mime: &str, data: &[u8]) -> (String, Vec<u8>) {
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

async fn upload(a: &App, mime: &str, data: &[u8]) -> Res {
    let (ct, body) = multipart(mime, data);
    let req = a.req("POST", "/api/assets").header(header::CONTENT_TYPE, ct).body(Body::from(body)).unwrap();
    a.send(req).await
}

#[tokio::test]
async fn asset_upload_and_get() {
    let a = app(None);
    let png = b"\x89PNG\r\n\x1a\nfakebytes";
    let r = upload(&a, "image/png", png).await;
    assert_eq!(r.status, StatusCode::CREATED);
    let v = r.json();
    let aid = v["id"].as_str().unwrap().to_string();
    assert_eq!(v["url"], format!("/api/assets/{aid}"));
    assert_eq!(v["mime"], "image/png");

    let r = a.call("GET", &format!("/api/assets/{aid}"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.bytes, png);
    assert_eq!(r.headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(r.headers[header::CACHE_CONTROL], "public, max-age=31536000, immutable");

    let r = upload(&a, "text/html", b"<script>").await;
    assert_eq!(r.status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(a.call("GET", "/api/assets/../../etc", None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(
        a.call("GET", "/api/assets/01900000-0000-7000-8000-000000000000", None).await.status,
        StatusCode::NOT_FOUND
    );

    let big = vec![0u8; 20 * 1024 * 1024 + 1];
    let r = upload(&a, "image/png", &big).await;
    assert_eq!(r.status, StatusCode::PAYLOAD_TOO_LARGE);
}

#[tokio::test]
async fn export_zip_structure() {
    let a = app(None);
    let aid = upload(&a, "image/jpeg", b"jpegdata").await.json()["id"].as_str().unwrap().to_string();
    let p = id(&a.create(json!({ "title": "Projekt", "content": "root" })).await);
    a.create(json!({ "title": "Projekt", "content": "dup" })).await;
    a.create(json!({ "title": "a/b", "content": "" })).await;
    a.create(json!({ "title": "", "content": "" })).await;
    let k =
        id(&a.create(json!({ "parentId": p, "title": "Kind", "content": format!("![x](/api/assets/{aid})") })).await);
    a.create(json!({ "parentId": k, "title": "Enkel" })).await;
    let gone = id(&a.create(json!({ "title": "Weg" })).await);
    a.call("DELETE", &format!("/api/pages/{gone}"), None).await;

    let r = a.call("GET", "/api/export", None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.headers[header::CONTENT_TYPE], "application/zip");
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(r.bytes)).unwrap();
    let mut names: Vec<String> = zip.file_names().map(|n| n.unwrap().to_string()).collect();
    names.sort();
    let expected = [
        "Ohne Titel.md",
        "Projekt (2).md",
        "Projekt.md",
        "Projekt/",
        "Projekt/Kind.md",
        "Projekt/Kind/",
        "Projekt/Kind/Enkel.md",
        "_assets/",
        &format!("_assets/{aid}.jpg"),
        "a_b.md",
    ];
    let mut expected: Vec<String> = expected.iter().map(|s| s.to_string()).collect();
    expected.sort();
    assert_eq!(names, expected);

    let mut s = String::new();
    zip.by_name("Projekt/Kind.md").unwrap().read_to_string(&mut s).unwrap();
    assert_eq!(s, format!("![x](../_assets/{aid}.jpg)"));
    let mut s = String::new();
    zip.by_name("Projekt.md").unwrap().read_to_string(&mut s).unwrap();
    assert_eq!(s, "root");
}

#[tokio::test]
async fn events_stream_delivers_page_event() {
    let a = app(None);
    let res = a.router.clone().oneshot(a.req("GET", "/api/events").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "text/event-stream");
    let mut body = res.into_body();

    let req = a
        .req("POST", "/api/pages")
        .header(header::CONTENT_TYPE, "application/json")
        .header("X-Client-Id", "tab-1")
        .body(Body::from(json!({ "title": "Live" }).to_string()))
        .unwrap();
    a.send(req).await;

    let frame = tokio::time::timeout(std::time::Duration::from_secs(5), body.frame()).await.unwrap().unwrap().unwrap();
    let text = String::from_utf8(frame.into_data().unwrap().to_vec()).unwrap();
    let data = text.trim().strip_prefix("data: ").unwrap();
    let ev: Value = serde_json::from_str(data).unwrap();
    assert_eq!(ev["type"], "page");
    assert_eq!(ev["page"]["title"], "Live");
    assert_eq!(ev["origin"], "tab-1");
}
