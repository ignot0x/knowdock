//! SQLite-Zugriff: eine Writer-Connection hinter Mutex, kleiner Read-Pool.
//! Alle Zugriffe laufen über `spawn_blocking`, der async-Runtime wird nie blockiert.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, Transaction, TransactionBehavior};

use crate::error::{ApiError, ApiResult};

const MAX_IDLE_READERS: usize = 4;

#[derive(Clone)]
pub struct Db {
    inner: Arc<Inner>,
}

struct Inner {
    path: PathBuf,
    writer: Mutex<Connection>,
    readers: Mutex<Vec<Connection>>,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

fn open_conn(path: &Path, read_only: bool) -> rusqlite::Result<Connection> {
    let c = Connection::open(path)?;
    c.busy_timeout(Duration::from_secs(5))?;
    let _mode: String = c.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    c.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF; PRAGMA temp_store=MEMORY;")?;
    if read_only {
        c.execute_batch("PRAGMA query_only=1;")?;
    }
    Ok(c)
}

impl Db {
    pub fn open(path: &Path) -> rusqlite::Result<Db> {
        let mut writer = open_conn(path, false)?;
        migrate(&mut writer)?;
        Ok(Db {
            inner: Arc::new(Inner {
                path: path.to_path_buf(),
                writer: Mutex::new(writer),
                readers: Mutex::new(Vec::new()),
            }),
        })
    }

    /// Synchroner Schreibzugriff (nur für Start-Initialisierung, nicht im async-Kontext verwenden).
    pub fn blocking_write<T>(&self, f: impl FnOnce(&Transaction) -> ApiResult<T>) -> ApiResult<T> {
        let mut conn = lock(&self.inner.writer);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let r = f(&tx)?;
        tx.commit()?;
        Ok(r)
    }

    /// Lesezugriff in einer (konsistenten) Lese-Transaktion.
    pub async fn read<T, F>(&self, f: F) -> ApiResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&Connection) -> ApiResult<T> + Send + 'static,
    {
        let inner = self.inner.clone();
        tokio::task::spawn_blocking(move || {
            let pooled = lock(&inner.readers).pop();
            let conn = match pooled {
                Some(c) => c,
                None => open_conn(&inner.path, true)?,
            };
            let result = (|| {
                let tx = conn.unchecked_transaction()?;
                let r = f(&tx)?;
                tx.finish()?;
                Ok(r)
            })();
            let mut pool = lock(&inner.readers);
            if pool.len() < MAX_IDLE_READERS {
                pool.push(conn);
            }
            result
        })
        .await
        .map_err(|e| ApiError::internal(format!("Task-Fehler: {e}")))?
    }

    /// Schreibzugriff in einer IMMEDIATE-Transaktion (Commit bei `Ok`).
    pub async fn write<T, F>(&self, f: F) -> ApiResult<T>
    where
        T: Send + 'static,
        F: FnOnce(&Transaction) -> ApiResult<T> + Send + 'static,
    {
        let inner = self.inner.clone();
        tokio::task::spawn_blocking(move || {
            let mut conn = lock(&inner.writer);
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let r = f(&tx)?;
            tx.commit()?;
            Ok(r)
        })
        .await
        .map_err(|e| ApiError::internal(format!("Task-Fehler: {e}")))?
    }
}

const MIGRATIONS: &[&str] = &[
    // v1
    r#"
    CREATE TABLE pages (
        rid          INTEGER PRIMARY KEY,
        id           TEXT NOT NULL UNIQUE,
        parent_id    TEXT,
        title        TEXT NOT NULL DEFAULT '',
        title_norm   TEXT NOT NULL DEFAULT '',
        icon         TEXT,
        content      TEXT NOT NULL DEFAULT '',
        sort_key     TEXT NOT NULL,
        rev          INTEGER NOT NULL DEFAULT 1,
        created      INTEGER NOT NULL,
        updated      INTEGER NOT NULL,
        deleted_at   INTEGER,
        deleted_root TEXT
    );
    CREATE INDEX idx_pages_parent ON pages(parent_id, sort_key);
    CREATE INDEX idx_pages_title ON pages(title_norm, updated);
    CREATE INDEX idx_pages_deleted_root ON pages(deleted_root);

    CREATE TABLE links (
        src       TEXT NOT NULL,
        dst_title TEXT NOT NULL,
        dst       TEXT,
        PRIMARY KEY (src, dst_title)
    ) WITHOUT ROWID;
    CREATE INDEX idx_links_dst ON links(dst);
    CREATE INDEX idx_links_title ON links(dst_title);

    CREATE TABLE sessions (
        token   TEXT PRIMARY KEY,
        expires INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE assets (
        id      TEXT PRIMARY KEY,
        mime    TEXT NOT NULL,
        size    INTEGER NOT NULL,
        created INTEGER NOT NULL
    ) WITHOUT ROWID;

    CREATE VIRTUAL TABLE pages_fts USING fts5(
        title, content,
        content='pages', content_rowid='rid',
        tokenize='unicode61 remove_diacritics 2',
        prefix='2 3'
    );
    CREATE TRIGGER pages_fts_ai AFTER INSERT ON pages BEGIN
        INSERT INTO pages_fts(rowid, title, content) VALUES (new.rid, new.title, new.content);
    END;
    CREATE TRIGGER pages_fts_ad AFTER DELETE ON pages BEGIN
        INSERT INTO pages_fts(pages_fts, rowid, title, content) VALUES ('delete', old.rid, old.title, old.content);
    END;
    CREATE TRIGGER pages_fts_au AFTER UPDATE OF title, content ON pages BEGIN
        INSERT INTO pages_fts(pages_fts, rowid, title, content) VALUES ('delete', old.rid, old.title, old.content);
        INSERT INTO pages_fts(rowid, title, content) VALUES (new.rid, new.title, new.content);
    END;
    "#,
    // v2: Sessions an Passwort-Fingerprint binden, Metadaten (Installations-Salt, Seed-Flag)
    r#"
    ALTER TABLE sessions ADD COLUMN fp TEXT NOT NULL DEFAULT '';
    CREATE TABLE meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
    ) WITHOUT ROWID;
    "#,
];

fn migrate(conn: &mut Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    for (i, sql) in MIGRATIONS.iter().enumerate().skip(version as usize) {
        let tx = conn.transaction()?;
        tx.execute_batch(sql)?;
        tx.pragma_update(None, "user_version", (i + 1) as i64)?;
        tx.commit()?;
        tracing::info!(version = i + 1, "migration angewendet");
    }
    Ok(())
}
