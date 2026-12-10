//! Integrationstests: Zugriffskontrolle, Freigaben, Isolation zwischen Benutzern.

mod common;

use std::time::Duration;

use axum::body::Body;
use axum::http::StatusCode;
use common::{app, id, up};
use http_body_util::BodyExt;
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use tower::ServiceExt;

async fn next_event(body: &mut Body) -> Option<Value> {
    let frame = tokio::time::timeout(Duration::from_secs(5), body.frame()).await.ok()??.ok()?;
    let data = frame.into_data().ok()?;
    let text = String::from_utf8(data.to_vec()).ok()?;
    let data = text.trim().strip_prefix("data: ")?.to_string();
    serde_json::from_str(&data).ok()
}

async fn expect_no_event(body: &mut Body) {
    let got = tokio::time::timeout(Duration::from_millis(400), body.frame()).await;
    assert!(got.is_err(), "unerwartetes Event: {got:?}");
}

async fn open_sse(a: &common::App) -> Body {
    let res = a.router.clone().oneshot(a.req("GET", "/api/events").body(Body::empty()).unwrap()).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    res.into_body()
}

#[tokio::test]
async fn pages_are_isolated_between_users() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let pa = id(&a.create(json!({ "title": "Geheim", "content": "nur für A" })).await);
    let pb = id(&b.create(json!({ "title": "B-Seite", "content": "nur für B" })).await);

    // Bäume
    let ta = a.tree().await;
    assert_eq!(ta.len(), 1);
    assert_eq!(ta[0]["id"], pa.as_str());
    assert_eq!(ta[0]["role"], "owner");
    let tb = b.tree().await;
    assert_eq!(tb.len(), 1);
    assert_eq!(tb[0]["id"], pb.as_str());
    assert_eq!(a.call("GET", "/api/tree", None).await.json()["sharedRoots"], json!([]));

    // fremde Seiten: 404 (nicht 403)
    for (from, target) in [(&a, &pb), (&b, &pa)] {
        assert_eq!(from.call("GET", &format!("/api/pages/{target}"), None).await.status, StatusCode::NOT_FOUND);
        let r = from.call("PUT", &format!("/api/pages/{target}"), Some(json!({ "rev": 1, "title": "x" }))).await;
        assert_eq!(r.status, StatusCode::NOT_FOUND);
        assert_eq!(
            from.call("POST", &format!("/api/pages/{target}/move"), Some(json!({ "parentId": null }))).await.status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(from.call("DELETE", &format!("/api/pages/{target}"), None).await.status, StatusCode::NOT_FOUND);
        assert_eq!(
            from.call("POST", &format!("/api/pages/{target}/restore"), None).await.status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            from.call("DELETE", &format!("/api/pages/{target}/purge"), None).await.status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            from.call("GET", &format!("/api/pages/{target}/backlinks"), None).await.status,
            StatusCode::NOT_FOUND
        );
        assert_eq!(from.call("GET", &format!("/api/pages/{target}/shares"), None).await.status, StatusCode::NOT_FOUND);
    }

    // Suche, Graph, Papierkorb, Export
    let r = b.call("GET", "/api/search?q=geheim", None).await.json();
    assert!(r["results"].as_array().unwrap().is_empty());
    let r = a.call("GET", "/api/search?q=geheim", None).await.json();
    assert_eq!(r["results"].as_array().unwrap().len(), 1);
    let g = b.call("GET", "/api/graph", None).await.json();
    assert_eq!(g["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(g["nodes"][0]["id"], pb.as_str());

    // Papierkorb nur eigene Seiten
    a.call("DELETE", &format!("/api/pages/{pa}"), None).await;
    assert_eq!(a.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().len(), 1);
    assert!(b.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().is_empty());

    // Export nur eigene Seiten
    let r = b.call("GET", "/api/export", None).await;
    let zip = zip::ZipArchive::new(std::io::Cursor::new(r.bytes)).unwrap();
    let names: Vec<String> = zip.file_names().map(|n| n.unwrap().to_string()).collect();
    assert_eq!(names, ["B-Seite.md"]);
}

#[tokio::test]
async fn share_grants_access_to_subtree() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let root = id(&a.create(json!({ "title": "Projekt", "content": "Wurzel" })).await);
    let child = id(&a.create(json!({ "parentId": root, "title": "Kind", "content": "Text" })).await);
    let other = id(&a.create(json!({ "title": "Privat" })).await);

    // ohne Freigabe: nichts sichtbar
    assert_eq!(b.call("GET", &format!("/api/pages/{root}"), None).await.status, StatusCode::NOT_FOUND);

    // Freigabe als Leser
    let r = a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"], json!([{ "id": root, "role": "read", "ownerName": "Admin" }]));
    let pages = tree["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 2, "Wurzel + Kind, nicht die private Seite");
    let p_root = pages.iter().find(|p| p["id"] == root.as_str()).unwrap();
    let p_child = pages.iter().find(|p| p["id"] == child.as_str()).unwrap();
    assert_eq!(p_root["parentId"], Value::Null, "fremde Wurzel hat parentId null");
    assert_eq!(p_root["role"], "read");
    assert_eq!(p_root["shared"], true);
    assert_eq!(p_root["ownerId"], a.call("GET", "/api/me", None).await.json()["user"]["id"]);
    assert_eq!(p_child["parentId"], root.as_str());
    assert_eq!(p_child["role"], "read");
    assert_eq!(b.call("GET", &format!("/api/pages/{other}"), None).await.status, StatusCode::NOT_FOUND);

    // Lesen ist erlaubt
    let r = b.call("GET", &format!("/api/pages/{child}"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["content"], "Text");
    assert_eq!(r.json()["role"], "read");
    let r = b.call("GET", "/api/search?q=kind", None).await.json();
    assert_eq!(r["results"].as_array().unwrap().len(), 1);
    assert_eq!(b.call("GET", "/api/graph", None).await.json()["nodes"].as_array().unwrap().len(), 2);

    // Schreiben ist verboten (403, denn die Seite ist sichtbar)
    for (method, uri, body) in [
        ("PUT", format!("/api/pages/{child}"), Some(json!({ "rev": 1, "title": "x" }))),
        ("POST", "/api/pages".to_string(), Some(json!({ "parentId": child, "title": "Neu" }))),
        ("POST", format!("/api/pages/{child}/move"), Some(json!({ "parentId": root }))),
        ("DELETE", format!("/api/pages/{child}"), None),
        ("PUT", format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))),
    ] {
        let r = b.call(method, &uri, body).await;
        assert_eq!(r.status, StatusCode::FORBIDDEN, "{method} {uri} → {:?}", r.json());
    }
    // Papierkorb ist privat: Wiederherstellen/endgültig löschen verrät die Existenz nicht (404)
    assert_eq!(b.call("POST", &format!("/api/pages/{child}/restore"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(b.call("DELETE", &format!("/api/pages/{child}/purge"), None).await.status, StatusCode::NOT_FOUND);
    // Papierkorb/Export bleiben eigene Seiten
    assert!(b.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().is_empty());

    // Rolle auf edit hochstufen
    a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    let r = b.call("GET", &format!("/api/pages/{root}"), None).await;
    assert_eq!(r.json()["role"], "edit");
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"][0]["role"], "edit");

    // Bearbeiten: Inhalt/Titel/Icon
    let r = b.call("PUT", &format!("/api/pages/{child}"), Some(json!({ "rev": 1, "content": "von B", "title": "Kind 2" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["updatedBy"], "Zweiter");
    let page = a.call("GET", &format!("/api/pages/{child}"), None).await.json();
    assert_eq!(page["content"], "von B");
    assert_eq!(page["updatedBy"], "Zweiter");

    // Unterseite anlegen: Owner bleibt der Besitzer des Teilbaums
    let new = b.create(json!({ "parentId": root, "title": "Von B" })).await;
    assert_eq!(new["ownerId"], page["ownerId"]);
    assert_eq!(new["role"], "edit");
    let a_tree = a.tree().await;
    assert!(a_tree.iter().any(|p| p["id"] == new["id"].as_str().unwrap() && p["role"] == "owner"));

    // innerhalb des Teilbaums verschieben
    let r = b.call("POST", &format!("/api/pages/{}/move", id(&new)), Some(json!({ "parentId": child }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["parentId"], child.as_str());

    // nicht aus dem Teilbaum heraus …
    let r = b.call("POST", &format!("/api/pages/{child}/move"), Some(json!({ "parentId": null }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    // … und nicht in eine Seite, die B nicht sehen darf (404 verrät die Existenz nicht)
    let r = b.call("POST", &format!("/api/pages/{}/move", id(&new)), Some(json!({ "parentId": other }))).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    // auch nicht in einen zweiten geteilten Teilbaum, in dem B schreiben dürfte
    a.call("PUT", &format!("/api/pages/{other}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    let r = b.call("POST", &format!("/api/pages/{}/move", id(&new)), Some(json!({ "parentId": other }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN, "nicht in einen fremden Teilbaum hinein");
    // in einer nur lesbaren Seite darf B nichts anlegen
    a.call("PUT", &format!("/api/pages/{other}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let r = b.call("POST", "/api/pages", Some(json!({ "parentId": other, "title": "X" }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    // Unterseite löschen geht, die Freigabe-Wurzel nicht
    let r = b.call("DELETE", &format!("/api/pages/{child}"), None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let r = b.call("DELETE", &format!("/api/pages/{root}"), None).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    // Freigabe entfernen → wieder 404
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    assert_eq!(a.call("DELETE", &format!("/api/pages/{root}/shares/{bid}"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(b.call("GET", &format!("/api/pages/{root}"), None).await.status, StatusCode::NOT_FOUND);
    assert!(b.tree().await.iter().all(|p| p["id"] != root.as_str()));
}

#[tokio::test]
async fn share_of_inner_page_hides_ancestors() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let root = id(&a.create(json!({ "title": "Wurzel" })).await);
    let mid = id(&a.create(json!({ "parentId": root, "title": "Mitte" })).await);
    let leaf = id(&a.create(json!({ "parentId": mid, "title": "Blatt" })).await);

    a.call("PUT", &format!("/api/pages/{mid}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"], json!([{ "id": mid, "role": "read", "ownerName": "Admin" }]));
    let pages = tree["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 2);
    assert!(pages.iter().any(|p| p["id"] == mid.as_str() && p["parentId"].is_null()));
    assert!(pages.iter().any(|p| p["id"] == leaf.as_str() && p["parentId"] == mid.as_str()));
    assert_eq!(b.call("GET", &format!("/api/pages/{root}"), None).await.status, StatusCode::NOT_FOUND);

    // zusätzlich die Wurzel teilen: Mitte ist keine Wurzel mehr
    a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"], json!([{ "id": root, "role": "read", "ownerName": "Admin" }]));
    assert_eq!(tree["pages"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn highest_role_wins() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let root = id(&a.create(json!({ "title": "Wurzel" })).await);
    let child = id(&a.create(json!({ "parentId": root, "title": "Kind" })).await);
    a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    a.call("PUT", &format!("/api/pages/{child}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let r = b.call("GET", &format!("/api/pages/{child}"), None).await;
    assert_eq!(r.json()["role"], "edit", "höhere Freigabe des Vorfahren gewinnt");
    // Kind ist eine Freigabe-Wurzel → darf nicht gelöscht werden
    assert_eq!(b.call("DELETE", &format!("/api/pages/{child}"), None).await.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn assets_are_visible_via_referencing_pages() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let c = a.add_user("c@test.de").await;
    let used = up(&a, b"used").await;
    let unused = up(&a, b"unused").await;
    let p = id(&a.create(json!({ "title": "Mit Bild", "content": format!("![](/api/assets/{used})") })).await);
    a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;

    assert_eq!(a.call("GET", &format!("/api/assets/{used}"), None).await.status, StatusCode::OK);
    assert_eq!(a.call("GET", &format!("/api/assets/{unused}"), None).await.status, StatusCode::OK, "Owner darf immer");
    assert_eq!(b.call("GET", &format!("/api/assets/{used}"), None).await.status, StatusCode::OK);
    assert_eq!(b.call("GET", &format!("/api/assets/{unused}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(c.call("GET", &format!("/api/assets/{used}"), None).await.status, StatusCode::NOT_FOUND);

    // B lädt selbst hoch: B ist Owner, A sieht es nur über eine Seite
    let b_asset = up(&b, b"von-b").await;
    assert_eq!(b.call("GET", &format!("/api/assets/{b_asset}"), None).await.status, StatusCode::OK);
    assert_eq!(a.call("GET", &format!("/api/assets/{b_asset}"), None).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn wikilinks_resolve_only_within_accessible_pages() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let a_ziel = id(&a.create(json!({ "title": "Ziel" })).await);
    let b_src = id(&b.create(json!({ "title": "Quelle", "content": "siehe [[Ziel]]" })).await);

    // B darf A's Seite nicht sehen → der Link bleibt unaufgelöst
    let src = b_src.clone();
    let dst: Option<String> = a
        .state
        .db
        .read(move |c| Ok(c.query_row("SELECT dst FROM links WHERE src = ?1", [&src], |r| r.get(0)).optional()?))
        .await
        .unwrap()
        .flatten();
    assert_eq!(dst, None);
    // A sieht in den Backlinks seiner Seite nichts von B
    let r = a.call("GET", &format!("/api/pages/{a_ziel}/backlinks"), None).await.json();
    assert!(r["pages"].as_array().unwrap().is_empty());

    // B legt eine eigene Seite mit dem Titel an → Link löst auf B's Seite auf
    let b_ziel = id(&b.create(json!({ "title": "Ziel" })).await);
    let src = b_src.clone();
    let dst: Option<String> = a
        .state
        .db
        .read(move |c| Ok(c.query_row("SELECT dst FROM links WHERE src = ?1", [&src], |r| r.get(0)).optional()?))
        .await
        .unwrap()
        .flatten();
    assert_eq!(dst, Some(b_ziel.clone()));
    let r = b.call("GET", &format!("/api/pages/{b_ziel}/backlinks"), None).await.json();
    assert_eq!(r["pages"].as_array().unwrap().len(), 1);
    let g = b.call("GET", "/api/graph", None).await.json();
    assert_eq!(g["edges"].as_array().unwrap().len(), 1);
    assert_eq!(g["edges"][0]["dst"], b_ziel.as_str());

    // A's Seite bleibt unberührt
    let r = a.call("GET", &format!("/api/pages/{a_ziel}/backlinks"), None).await.json();
    assert!(r["pages"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn sse_events_are_filtered_per_user() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let mut stream_a = open_sse(&a).await;
    let mut stream_b = open_sse(&b).await;

    // private Seite von A: nur A bekommt das Event
    let p = id(&a.create(json!({ "title": "Privat" })).await);
    let ev = next_event(&mut stream_a).await.unwrap();
    assert_eq!(ev["type"], "page");
    assert_eq!(ev["page"]["id"], p.as_str());
    assert_eq!(ev["page"]["role"], "owner");
    expect_no_event(&mut stream_b).await;

    // Freigabe → B bekommt ein access-Event
    a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let ev = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev["type"], "access");
    expect_no_event(&mut stream_a).await;

    // Änderung an der geteilten Seite: beide bekommen sie – mit ihrer eigenen Rolle
    a.call("PUT", &format!("/api/pages/{p}"), Some(json!({ "rev": 1, "content": "neu" }))).await;
    let ev_a = next_event(&mut stream_a).await.unwrap();
    let ev_b = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev_a["page"]["role"], "owner");
    assert_eq!(ev_b["page"]["role"], "read");
    assert_eq!(ev_b["page"]["title"], "Privat");

    // Löschen: B bekommt die ID, weil die Seite für ihn sichtbar war
    a.call("DELETE", &format!("/api/pages/{p}"), None).await;
    let ev_a = next_event(&mut stream_a).await.unwrap();
    assert_eq!(ev_a["type"], "deleted");
    let ev_b = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev_b["type"], "deleted");
    assert_eq!(ev_b["ids"], json!([p]));

    // Freigabe entfernen → access-Event für B
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    a.call("DELETE", &format!("/api/pages/{p}/shares/{bid}"), None).await;
    let ev = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev["type"], "access");
}

#[tokio::test]
async fn purge_of_shared_page_notifies_grantees() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let p = id(&a.create(json!({ "title": "Weg" })).await);
    a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let mut stream_b = open_sse(&b).await;
    a.call("DELETE", &format!("/api/pages/{p}"), None).await;
    assert_eq!(next_event(&mut stream_b).await.unwrap()["type"], "deleted");
    a.call("DELETE", &format!("/api/pages/{p}/purge"), None).await;
    let ev = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev["type"], "access", "nach dem endgültigen Löschen muss der Baum neu geladen werden");
    assert!(b.tree().await.is_empty());
}

#[tokio::test]
async fn foreign_sibling_is_rejected() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let _own = a.create(json!({ "title": "A1" })).await;
    let foreign = id(&b.create(json!({ "title": "B1" })).await);

    // afterId/beforeId einer fremden Seite dürfen die eigene Sortierung nicht beeinflussen
    let r = a.call("POST", "/api/pages", Some(json!({ "title": "A2", "afterId": foreign }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["error"], "invalid_sibling");
    let own = id(&a.create(json!({ "title": "A3" })).await);
    let r = a.call("POST", &format!("/api/pages/{own}/move"), Some(json!({ "parentId": null, "beforeId": foreign }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    // eigene Geschwister funktionieren weiterhin
    let r = a.call("POST", "/api/pages", Some(json!({ "title": "A4", "afterId": own }))).await;
    assert_eq!(r.status, StatusCode::CREATED);
    assert_eq!(a.children(None).await, ["A1", "A3", "A4"]);
    assert_eq!(b.children(None).await, ["B1"]);
}

#[tokio::test]
async fn bearer_token_sees_only_its_user() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let pa = id(&a.create(json!({ "title": "A" })).await);
    let _pb = id(&b.create(json!({ "title": "B" })).await);
    let token = b.call("POST", "/api/tokens", Some(json!({ "name": "t", "scope": "read" }))).await.json()["token"]
        .as_str()
        .unwrap()
        .to_string();
    let mut t = a.anon();
    t.token = Some(token);
    let tree = t.tree().await;
    assert_eq!(tree.len(), 1);
    assert_eq!(tree[0]["title"], "B");
    assert_eq!(t.call("GET", &format!("/api/pages/{pa}"), None).await.status, StatusCode::NOT_FOUND);
}
