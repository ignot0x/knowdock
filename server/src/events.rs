//! Live-Updates per Server-Sent Events (tokio broadcast).
//!
//! Gesendet wird ein Roh-Event an alle Verbindungen; jede Verbindung filtert und rendert
//! ihn für ihren Benutzer (nur zugängliche Seiten, Rolle und sichtbarer Parent sind
//! benutzerabhängig).

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures_util::Stream;
use serde_json::{Value, json};
use tokio::sync::broadcast;

use crate::AppState;
use crate::acl;
use crate::auth::{AuthUser, Credentials, credentials_still_valid};
use crate::model;

/// Roh-Event (vor der Filterung pro Verbindung).
#[derive(Clone, Debug)]
pub enum Ev {
    /// Seite erstellt/geändert/verschoben.
    Page { id: String, origin: Option<String> },
    /// `only`: nur an diese Benutzer zustellen (ohne DB-Prüfung) – für endgültig gelöschte Seiten.
    Deleted { ids: Vec<String>, origin: Option<String>, only: Option<Vec<String>> },
    Restored { ids: Vec<String>, origin: Option<String> },
    /// Freigaben der genannten Benutzer haben sich geändert → Baum neu laden.
    Access { users: Vec<String>, origin: Option<String> },
}

/// Änderung, die nach dem Commit als Event gesendet wird.
#[derive(Debug, Clone)]
pub enum Change {
    Page(String),
    Deleted(Vec<String>),
    Restored(Vec<String>),
}

#[derive(Clone)]
pub struct Events {
    tx: broadcast::Sender<Arc<Ev>>,
}

impl Default for Events {
    fn default() -> Self {
        Self { tx: broadcast::channel(1024).0 }
    }
}

/// `X-Client-Id` des Requests (für `origin` im Event).
pub fn origin(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-client-id")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.is_empty() && s.len() <= 128)
        .map(str::to_owned)
}

impl Events {
    pub fn subscribe(&self) -> broadcast::Receiver<Arc<Ev>> {
        self.tx.subscribe()
    }

    fn send(&self, ev: Ev) {
        // Fehler = keine Empfänger, egal.
        let _ = self.tx.send(Arc::new(ev));
    }

    pub fn page(&self, id: &str, origin: Option<&str>) {
        self.send(Ev::Page { id: id.to_owned(), origin: origin.map(str::to_owned) });
    }

    pub fn deleted(&self, ids: &[String], origin: Option<&str>) {
        self.send(Ev::Deleted { ids: ids.to_vec(), origin: origin.map(str::to_owned), only: None });
    }

    /// `deleted` gezielt an bestimmte Benutzer (Seiten existieren nicht mehr in der DB).
    pub fn deleted_for(&self, ids: &[String], users: &[String], origin: Option<&str>) {
        self.send(Ev::Deleted { ids: ids.to_vec(), origin: origin.map(str::to_owned), only: Some(users.to_vec()) });
    }

    pub fn restored(&self, ids: &[String], origin: Option<&str>) {
        self.send(Ev::Restored { ids: ids.to_vec(), origin: origin.map(str::to_owned) });
    }

    pub fn access(&self, users: &[String], origin: Option<&str>) {
        self.send(Ev::Access { users: users.to_vec(), origin: origin.map(str::to_owned) });
    }

    pub fn emit(&self, changes: &[Change], origin: Option<&str>) {
        for c in changes {
            match c {
                Change::Page(id) => self.page(id, origin),
                Change::Deleted(ids) => self.deleted(ids, origin),
                Change::Restored(ids) => self.restored(ids, origin),
            }
        }
    }
}

fn payload(mut v: Value, origin: &Option<String>) -> String {
    if let Some(o) = origin {
        v["origin"] = Value::String(o.clone());
    }
    v.to_string()
}

/// Rendert ein Roh-Event für einen Benutzer; `None`, wenn es für ihn nicht relevant ist.
async fn render(st: &AppState, user_id: &str, ev: &Ev) -> Option<String> {
    match ev {
        Ev::Page { id, origin } => {
            let (uid, pid) = (user_id.to_owned(), id.clone());
            let meta = st.db.read(move |c| Ok(model::load_meta_for(c, &uid, &pid, true)?)).await.ok()??;
            Some(payload(json!({ "type": "page", "page": meta }), origin))
        }
        Ev::Deleted { ids, origin, only } => {
            let (uid, ids) = (user_id.to_owned(), ids.clone());
            let visible: Vec<String> = match only {
                // gezieltes Event: keine DB-Prüfung möglich (Seiten sind schon gelöscht)
                Some(users) if users.iter().any(|u| u == user_id) => ids,
                Some(_) => return None,
                None => st.db.read(move |c| Ok(acl::filter_accessible(c, &uid, &ids)?)).await.ok()?,
            };
            if visible.is_empty() {
                return None;
            }
            Some(payload(json!({ "type": "deleted", "ids": visible }), origin))
        }
        Ev::Restored { ids, origin } => {
            let (uid, ids) = (user_id.to_owned(), ids.clone());
            let visible: Vec<String> =
                st.db.read(move |c| Ok(acl::filter_accessible(c, &uid, &ids)?)).await.ok()?;
            if visible.is_empty() {
                return None;
            }
            Some(payload(json!({ "type": "restored", "ids": visible }), origin))
        }
        Ev::Access { users, origin } => {
            if users.iter().any(|u| u == user_id) {
                Some(payload(json!({ "type": "access" }), origin))
            } else {
                None
            }
        }
    }
}

/// Zugangsdaten einer SSE-Verbindung werden regelmäßig neu geprüft: nach Logout,
/// Passwortwechsel, Reset oder Token-Widerruf endet der Stream.
const REAUTH_INTERVAL: Duration = Duration::from_secs(60);

pub async fn sse(
    State(st): State<AppState>,
    auth: AuthUser,
    headers: HeaderMap,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = st.events.subscribe();
    let uid = auth.id.clone();
    let creds = Credentials::from_headers(&headers);
    let stream = futures_util::stream::unfold(
        (rx, st, uid, creds, tokio::time::Instant::now()),
        |(mut rx, st, uid, creds, mut checked)| async move {
            loop {
                let deadline = checked + REAUTH_INTERVAL;
                let wake = tokio::select! {
                    res = rx.recv() => Some(res),
                    _ = tokio::time::sleep_until(deadline) => None,
                };
                match wake {
                    Some(Ok(ev)) => {
                        if let Some(data) = render(&st, &uid, &ev).await {
                            return Some((Ok(Event::default().data(data)), (rx, st, uid, creds, checked)));
                        }
                    }
                    // Bei Überlauf Stream beenden: Client verbindet neu und lädt den Baum frisch.
                    Some(Err(broadcast::error::RecvError::Lagged(_)))
                    | Some(Err(broadcast::error::RecvError::Closed)) => return None,
                    None => {
                        let valid = match &creds {
                            Some(c) => credentials_still_valid(&st, c, &uid).await,
                            None => false,
                        };
                        if !valid {
                            return None;
                        }
                        checked = tokio::time::Instant::now();
                    }
                }
            }
        },
    );
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
}
