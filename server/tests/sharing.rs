//! Integration tests: access control, shares, isolation between users.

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
    assert!(got.is_err(), "unexpected event: {got:?}");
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
    let pa = id(&a.create(json!({ "title": "Secret", "content": "only for A" })).await);
    let pb = id(&b.create(json!({ "title": "B page", "content": "only for B" })).await);

    // trees
    let ta = a.tree().await;
    assert_eq!(ta.len(), 1);
    assert_eq!(ta[0]["id"], pa.as_str());
    assert_eq!(ta[0]["role"], "owner");
    let tb = b.tree().await;
    assert_eq!(tb.len(), 1);
    assert_eq!(tb[0]["id"], pb.as_str());
    assert_eq!(a.call("GET", "/api/tree", None).await.json()["sharedRoots"], json!([]));

    // foreign pages: 404 (not 403)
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

    // search, graph, trash, export
    let r = b.call("GET", "/api/search?q=secret", None).await.json();
    assert!(r["results"].as_array().unwrap().is_empty());
    let r = a.call("GET", "/api/search?q=secret", None).await.json();
    assert_eq!(r["results"].as_array().unwrap().len(), 1);
    let g = b.call("GET", "/api/graph", None).await.json();
    assert_eq!(g["nodes"].as_array().unwrap().len(), 1);
    assert_eq!(g["nodes"][0]["id"], pb.as_str());

    // trash: own pages only
    a.call("DELETE", &format!("/api/pages/{pa}"), None).await;
    assert_eq!(a.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().len(), 1);
    assert!(b.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().is_empty());

    // export: own pages only
    let r = b.call("GET", "/api/export", None).await;
    let zip = zip::ZipArchive::new(std::io::Cursor::new(r.bytes)).unwrap();
    let names: Vec<String> = zip.file_names().map(|n| n.unwrap().to_string()).collect();
    assert_eq!(names, ["B page.md"]);
}

#[tokio::test]
async fn share_grants_access_to_subtree() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let root = id(&a.create(json!({ "title": "Project", "content": "Root" })).await);
    let child = id(&a.create(json!({ "parentId": root, "title": "Child", "content": "Text" })).await);
    let other = id(&a.create(json!({ "title": "Private" })).await);

    // without a share: nothing visible
    assert_eq!(b.call("GET", &format!("/api/pages/{root}"), None).await.status, StatusCode::NOT_FOUND);

    // share as reader
    let r = a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"], json!([{ "id": root, "role": "read", "ownerName": "Admin" }]));
    let pages = tree["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 2, "root + child, not the private page");
    let p_root = pages.iter().find(|p| p["id"] == root.as_str()).unwrap();
    let p_child = pages.iter().find(|p| p["id"] == child.as_str()).unwrap();
    assert_eq!(p_root["parentId"], Value::Null, "foreign root has parentId null");
    assert_eq!(p_root["role"], "read");
    assert_eq!(p_root["shared"], true);
    assert_eq!(p_root["ownerId"], a.call("GET", "/api/me", None).await.json()["user"]["id"]);
    assert_eq!(p_child["parentId"], root.as_str());
    assert_eq!(p_child["role"], "read");
    assert_eq!(b.call("GET", &format!("/api/pages/{other}"), None).await.status, StatusCode::NOT_FOUND);

    // reading is allowed
    let r = b.call("GET", &format!("/api/pages/{child}"), None).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["content"], "Text");
    assert_eq!(r.json()["role"], "read");
    let r = b.call("GET", "/api/search?q=child", None).await.json();
    assert_eq!(r["results"].as_array().unwrap().len(), 1);
    assert_eq!(b.call("GET", "/api/graph", None).await.json()["nodes"].as_array().unwrap().len(), 2);

    // writing is forbidden (403, since the page is visible)
    for (method, uri, body) in [
        ("PUT", format!("/api/pages/{child}"), Some(json!({ "rev": 1, "title": "x" }))),
        ("POST", "/api/pages".to_string(), Some(json!({ "parentId": child, "title": "New" }))),
        ("POST", format!("/api/pages/{child}/move"), Some(json!({ "parentId": root }))),
        ("DELETE", format!("/api/pages/{child}"), None),
        ("PUT", format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))),
    ] {
        let r = b.call(method, &uri, body).await;
        assert_eq!(r.status, StatusCode::FORBIDDEN, "{method} {uri} → {:?}", r.json());
    }
    // the trash is private: restore/delete permanently does not reveal existence (404)
    assert_eq!(b.call("POST", &format!("/api/pages/{child}/restore"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(b.call("DELETE", &format!("/api/pages/{child}/purge"), None).await.status, StatusCode::NOT_FOUND);
    // trash/export stay own pages
    assert!(b.call("GET", "/api/trash", None).await.json()["pages"].as_array().unwrap().is_empty());

    // upgrade role to edit
    a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    let r = b.call("GET", &format!("/api/pages/{root}"), None).await;
    assert_eq!(r.json()["role"], "edit");
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"][0]["role"], "edit");

    // editing: content/title/icon
    let r = b.call("PUT", &format!("/api/pages/{child}"), Some(json!({ "rev": 1, "content": "from B", "title": "Child 2" }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["updatedBy"], "Second");
    let page = a.call("GET", &format!("/api/pages/{child}"), None).await.json();
    assert_eq!(page["content"], "from B");
    assert_eq!(page["updatedBy"], "Second");

    // create a subpage: the owner stays the owner of the subtree
    let new = b.create(json!({ "parentId": root, "title": "From B" })).await;
    assert_eq!(new["ownerId"], page["ownerId"]);
    assert_eq!(new["role"], "edit");
    let a_tree = a.tree().await;
    assert!(a_tree.iter().any(|p| p["id"] == new["id"].as_str().unwrap() && p["role"] == "owner"));

    // move within the subtree
    let r = b.call("POST", &format!("/api/pages/{}/move", id(&new)), Some(json!({ "parentId": child }))).await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.json()["parentId"], child.as_str());

    // not out of the subtree …
    let r = b.call("POST", &format!("/api/pages/{child}/move"), Some(json!({ "parentId": null }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);
    // … and not into a page that B may not see (404 does not reveal existence)
    let r = b.call("POST", &format!("/api/pages/{}/move", id(&new)), Some(json!({ "parentId": other }))).await;
    assert_eq!(r.status, StatusCode::NOT_FOUND);
    // nor into a second shared subtree where B would be allowed to write
    a.call("PUT", &format!("/api/pages/{other}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    let r = b.call("POST", &format!("/api/pages/{}/move", id(&new)), Some(json!({ "parentId": other }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN, "not into a foreign subtree");
    // B may not create anything in a read-only page
    a.call("PUT", &format!("/api/pages/{other}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let r = b.call("POST", "/api/pages", Some(json!({ "parentId": other, "title": "X" }))).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    // deleting a subpage works, the share root does not
    let r = b.call("DELETE", &format!("/api/pages/{child}"), None).await;
    assert_eq!(r.status, StatusCode::NO_CONTENT);
    let r = b.call("DELETE", &format!("/api/pages/{root}"), None).await;
    assert_eq!(r.status, StatusCode::FORBIDDEN);

    // remove the share → 404 again
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    assert_eq!(a.call("DELETE", &format!("/api/pages/{root}/shares/{bid}"), None).await.status, StatusCode::NO_CONTENT);
    assert_eq!(b.call("GET", &format!("/api/pages/{root}"), None).await.status, StatusCode::NOT_FOUND);
    assert!(b.tree().await.iter().all(|p| p["id"] != root.as_str()));
}

#[tokio::test]
async fn share_of_inner_page_hides_ancestors() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let root = id(&a.create(json!({ "title": "Root" })).await);
    let mid = id(&a.create(json!({ "parentId": root, "title": "Middle" })).await);
    let leaf = id(&a.create(json!({ "parentId": mid, "title": "Leaf" })).await);

    a.call("PUT", &format!("/api/pages/{mid}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"], json!([{ "id": mid, "role": "read", "ownerName": "Admin" }]));
    let pages = tree["pages"].as_array().unwrap();
    assert_eq!(pages.len(), 2);
    assert!(pages.iter().any(|p| p["id"] == mid.as_str() && p["parentId"].is_null()));
    assert!(pages.iter().any(|p| p["id"] == leaf.as_str() && p["parentId"] == mid.as_str()));
    assert_eq!(b.call("GET", &format!("/api/pages/{root}"), None).await.status, StatusCode::NOT_FOUND);

    // additionally share the root: middle is no longer a root
    a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let tree = b.call("GET", "/api/tree", None).await.json();
    assert_eq!(tree["sharedRoots"], json!([{ "id": root, "role": "read", "ownerName": "Admin" }]));
    assert_eq!(tree["pages"].as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn highest_role_wins() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let root = id(&a.create(json!({ "title": "Root" })).await);
    let child = id(&a.create(json!({ "parentId": root, "title": "Child" })).await);
    a.call("PUT", &format!("/api/pages/{root}/shares"), Some(json!({ "email": "b@test.de", "role": "edit" }))).await;
    a.call("PUT", &format!("/api/pages/{child}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let r = b.call("GET", &format!("/api/pages/{child}"), None).await;
    assert_eq!(r.json()["role"], "edit", "the ancestor's higher share wins");
    // child is a share root → must not be deleted
    assert_eq!(b.call("DELETE", &format!("/api/pages/{child}"), None).await.status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn assets_are_visible_via_referencing_pages() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let c = a.add_user("c@test.de").await;
    let used = up(&a, b"used").await;
    let unused = up(&a, b"unused").await;
    let p = id(&a.create(json!({ "title": "With image", "content": format!("![](/api/assets/{used})") })).await);
    a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;

    assert_eq!(a.call("GET", &format!("/api/assets/{used}"), None).await.status, StatusCode::OK);
    assert_eq!(a.call("GET", &format!("/api/assets/{unused}"), None).await.status, StatusCode::OK, "owner always may");
    assert_eq!(b.call("GET", &format!("/api/assets/{used}"), None).await.status, StatusCode::OK);
    assert_eq!(b.call("GET", &format!("/api/assets/{unused}"), None).await.status, StatusCode::NOT_FOUND);
    assert_eq!(c.call("GET", &format!("/api/assets/{used}"), None).await.status, StatusCode::NOT_FOUND);

    // B uploads itself: B is owner, A sees it only via a page
    let b_asset = up(&b, b"from-b").await;
    assert_eq!(b.call("GET", &format!("/api/assets/{b_asset}"), None).await.status, StatusCode::OK);
    assert_eq!(a.call("GET", &format!("/api/assets/{b_asset}"), None).await.status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn wikilinks_resolve_only_within_accessible_pages() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let a_target = id(&a.create(json!({ "title": "Target" })).await);
    let b_src = id(&b.create(json!({ "title": "Source", "content": "see [[Target]]" })).await);

    // B may not see A's page → the link stays unresolved
    let src = b_src.clone();
    let dst: Option<String> = a
        .state
        .db
        .read(move |c| Ok(c.query_row("SELECT dst FROM links WHERE src = ?1", [&src], |r| r.get(0)).optional()?))
        .await
        .unwrap()
        .flatten();
    assert_eq!(dst, None);
    // A sees nothing of B in its page's backlinks
    let r = a.call("GET", &format!("/api/pages/{a_target}/backlinks"), None).await.json();
    assert!(r["pages"].as_array().unwrap().is_empty());

    // B creates its own page with the title → the link resolves to B's page
    let b_target = id(&b.create(json!({ "title": "Target" })).await);
    let src = b_src.clone();
    let dst: Option<String> = a
        .state
        .db
        .read(move |c| Ok(c.query_row("SELECT dst FROM links WHERE src = ?1", [&src], |r| r.get(0)).optional()?))
        .await
        .unwrap()
        .flatten();
    assert_eq!(dst, Some(b_target.clone()));
    let r = b.call("GET", &format!("/api/pages/{b_target}/backlinks"), None).await.json();
    assert_eq!(r["pages"].as_array().unwrap().len(), 1);
    let g = b.call("GET", "/api/graph", None).await.json();
    assert_eq!(g["edges"].as_array().unwrap().len(), 1);
    assert_eq!(g["edges"][0]["dst"], b_target.as_str());

    // A's page stays untouched
    let r = a.call("GET", &format!("/api/pages/{a_target}/backlinks"), None).await.json();
    assert!(r["pages"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn sse_events_are_filtered_per_user() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let mut stream_a = open_sse(&a).await;
    let mut stream_b = open_sse(&b).await;

    // A's private page: only A gets the event
    let p = id(&a.create(json!({ "title": "Private" })).await);
    let ev = next_event(&mut stream_a).await.unwrap();
    assert_eq!(ev["type"], "page");
    assert_eq!(ev["page"]["id"], p.as_str());
    assert_eq!(ev["page"]["role"], "owner");
    expect_no_event(&mut stream_b).await;

    // share → B gets an access event
    a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let ev = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev["type"], "access");
    expect_no_event(&mut stream_a).await;

    // change to the shared page: both get it – with their own role
    a.call("PUT", &format!("/api/pages/{p}"), Some(json!({ "rev": 1, "content": "new" }))).await;
    let ev_a = next_event(&mut stream_a).await.unwrap();
    let ev_b = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev_a["page"]["role"], "owner");
    assert_eq!(ev_b["page"]["role"], "read");
    assert_eq!(ev_b["page"]["title"], "Private");

    // delete: B gets the ID because the page was visible to them
    a.call("DELETE", &format!("/api/pages/{p}"), None).await;
    let ev_a = next_event(&mut stream_a).await.unwrap();
    assert_eq!(ev_a["type"], "deleted");
    let ev_b = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev_b["type"], "deleted");
    assert_eq!(ev_b["ids"], json!([p]));

    // remove the share → access event for B
    let bid = b.call("GET", "/api/me", None).await.json()["user"]["id"].as_str().unwrap().to_string();
    a.call("DELETE", &format!("/api/pages/{p}/shares/{bid}"), None).await;
    let ev = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev["type"], "access");
}

#[tokio::test]
async fn purge_of_shared_page_notifies_grantees() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let p = id(&a.create(json!({ "title": "Gone" })).await);
    a.call("PUT", &format!("/api/pages/{p}/shares"), Some(json!({ "email": "b@test.de", "role": "read" }))).await;
    let mut stream_b = open_sse(&b).await;
    a.call("DELETE", &format!("/api/pages/{p}"), None).await;
    assert_eq!(next_event(&mut stream_b).await.unwrap()["type"], "deleted");
    a.call("DELETE", &format!("/api/pages/{p}/purge"), None).await;
    let ev = next_event(&mut stream_b).await.unwrap();
    assert_eq!(ev["type"], "access", "after permanent deletion the tree must be reloaded");
    assert!(b.tree().await.is_empty());
}

#[tokio::test]
async fn foreign_sibling_is_rejected() {
    let a = app().await;
    let b = a.add_user("b@test.de").await;
    let _own = a.create(json!({ "title": "A1" })).await;
    let foreign = id(&b.create(json!({ "title": "B1" })).await);

    // afterId/beforeId of a foreign page must not affect one's own ordering
    let r = a.call("POST", "/api/pages", Some(json!({ "title": "A2", "afterId": foreign }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);
    assert_eq!(r.json()["error"], "invalid_sibling");
    let own = id(&a.create(json!({ "title": "A3" })).await);
    let r = a.call("POST", &format!("/api/pages/{own}/move"), Some(json!({ "parentId": null, "beforeId": foreign }))).await;
    assert_eq!(r.status, StatusCode::BAD_REQUEST);

    // own siblings still work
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
