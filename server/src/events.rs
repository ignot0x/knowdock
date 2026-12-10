//! Live-Updates per Server-Sent Events (tokio broadcast).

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
use crate::model::PageMeta;

#[derive(Clone)]
pub struct Events {
    tx: broadcast::Sender<Arc<str>>,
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
    pub fn subscribe(&self) -> broadcast::Receiver<Arc<str>> {
        self.tx.subscribe()
    }

    fn send(&self, mut v: Value, origin: Option<&str>) {
        if let Some(o) = origin {
            v["origin"] = Value::String(o.to_owned());
        }
        // Fehler = keine Empfänger, egal.
        let _ = self.tx.send(Arc::from(v.to_string()));
    }

    pub fn page(&self, page: &PageMeta, origin: Option<&str>) {
        self.send(json!({ "type": "page", "page": page }), origin);
    }

    pub fn deleted(&self, ids: &[String], origin: Option<&str>) {
        self.send(json!({ "type": "deleted", "ids": ids }), origin);
    }

    pub fn restored(&self, ids: &[String], origin: Option<&str>) {
        self.send(json!({ "type": "restored", "ids": ids }), origin);
    }
}

pub async fn sse(State(st): State<AppState>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = st.events.subscribe();
    let stream = futures_util::stream::unfold(rx, |mut rx| async move {
        match rx.recv().await {
            Ok(msg) => Some((Ok(Event::default().data(&*msg)), rx)),
            // Bei Überlauf Stream beenden: Client verbindet neu und lädt den Baum frisch.
            Err(broadcast::error::RecvError::Lagged(_)) | Err(broadcast::error::RecvError::Closed) => None,
        }
    });
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(25)))
}
