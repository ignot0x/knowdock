//! ZIP-Export: Ordnerstruktur nach Seitenbaum, Assets unter `_assets/`.

use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Write};
use std::path::PathBuf;

use axum::body::Body;
use axum::extract::State;
use axum::http::{HeaderValue, header};
use axum::response::Response;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipWriter};

use crate::AppState;
use crate::assets::mime_ext;
use crate::auth::AuthUser;
use crate::error::{ApiError, ApiResult};

struct ExPage {
    id: String,
    title: String,
    content: String,
}

/// Bereinigt einen Titel zu einem portablen Dateinamen (ohne Endung).
pub fn sanitize(title: &str) -> String {
    let mut s: String =
        title
            .chars()
            .map(|c| {
                if c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') {
                    '_'
                } else {
                    c
                }
            })
            .collect();
    s = s.trim().trim_matches('.').trim().to_string();
    if s.chars().count() > 100 {
        s = s.chars().take(100).collect::<String>().trim_end().to_string();
    }
    if s.is_empty() {
        return "Ohne Titel".into();
    }
    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    const RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1",
        "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    if RESERVED.contains(&stem.as_str()) {
        s.push('_');
    }
    s
}

/// Ersetzt `/api/assets/<id>` durch relative Pfade in `_assets/`.
fn rewrite_assets(content: &str, depth: usize, exts: &HashMap<String, String>) -> String {
    const PREFIX: &str = "/api/assets/";
    if !content.contains(PREFIX) {
        return content.to_string();
    }
    let up = "../".repeat(depth);
    let mut out = String::with_capacity(content.len());
    let mut rest = content;
    while let Some(pos) = rest.find(PREFIX) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + PREFIX.len()..];
        let id_len = after.bytes().take_while(|b| b.is_ascii_hexdigit() || *b == b'-').count();
        let id = &after[..id_len];
        match exts.get(id) {
            Some(ext) => {
                out.push_str(&format!("{up}_assets/{id}.{ext}"));
                rest = &after[id_len..];
            }
            None => {
                out.push_str(PREFIX);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Sammelt alle in einem Inhalt referenzierten Asset-IDs.
fn collect_asset_ids(content: &str, out: &mut HashSet<String>) {
    const PREFIX: &str = "/api/assets/";
    let mut rest = content;
    while let Some(pos) = rest.find(PREFIX) {
        let after = &rest[pos + PREFIX.len()..];
        let id_len = after.bytes().take_while(|b| b.is_ascii_hexdigit() || *b == b'-').count();
        if id_len > 0 {
            out.insert(after[..id_len].to_string());
        }
        rest = &after[id_len..];
    }
}

struct Ctx<'a> {
    zip: ZipWriter<Cursor<Vec<u8>>>,
    children: HashMap<Option<String>, Vec<&'a ExPage>>,
    exts: &'a HashMap<String, String>,
}

fn unique_name(base: &str, used: &mut HashSet<String>) -> String {
    let mut name = base.to_string();
    let mut n = 2;
    while !used.insert(name.to_lowercase()) {
        name = format!("{base} ({n})");
        n += 1;
    }
    name
}

fn write_level(ctx: &mut Ctx, parent: Option<String>, prefix: &str, depth: usize) -> zip::result::ZipResult<()> {
    let Some(kids) = ctx.children.get(&parent).cloned() else { return Ok(()) };
    let mut used = HashSet::new();
    if depth == 0 {
        used.insert("_assets".to_string());
    }
    let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for p in kids {
        let name = unique_name(&sanitize(&p.title), &mut used);
        ctx.zip.start_file(format!("{prefix}{name}.md"), opts)?;
        ctx.zip.write_all(rewrite_assets(&p.content, depth, ctx.exts).as_bytes())?;
        if ctx.children.contains_key(&Some(p.id.clone())) {
            let dir = format!("{prefix}{name}/");
            ctx.zip.add_directory(dir.clone(), opts)?;
            write_level(ctx, Some(p.id.clone()), &dir, depth + 1)?;
        }
    }
    Ok(())
}

/// Export: nur eigene Seiten; Assets nur, wenn sie dem Benutzer gehören oder in einer
/// exportierten Seite referenziert sind.
pub async fn export(State(st): State<AppState>, auth: AuthUser) -> ApiResult<Response> {
    let assets_dir: PathBuf = (*st.assets_dir).clone();
    let uid = auth.id.clone();
    let bytes = st
        .db
        .read(move |c| {
            let mut pages = Vec::new();
            let mut parents = Vec::new();
            {
                let mut stmt = c.prepare(
                    "SELECT id, parent_id, title, content FROM pages \
                     WHERE deleted_at IS NULL AND owner_id = ?1 ORDER BY sort_key, id",
                )?;
                let mut rows = stmt.query([&uid])?;
                while let Some(r) = rows.next()? {
                    pages.push(ExPage { id: r.get(0)?, title: r.get(2)?, content: r.get(3)? });
                    parents.push(r.get::<_, Option<String>>(1)?);
                }
            }
            let mut referenced = HashSet::new();
            for p in &pages {
                collect_asset_ids(&p.content, &mut referenced);
            }
            let mut exts = HashMap::new();
            {
                let mut stmt = c.prepare("SELECT id, mime, owner_id FROM assets ORDER BY id")?;
                let mut rows = stmt.query([])?;
                while let Some(r) = rows.next()? {
                    let id: String = r.get(0)?;
                    let mime: String = r.get(1)?;
                    let owner: Option<String> = r.get(2)?;
                    if owner.as_deref() == Some(uid.as_str()) || referenced.contains(&id) {
                        exts.insert(id, mime_ext(&mime).to_string());
                    }
                }
            }
            let alive: HashSet<&str> = pages.iter().map(|p| p.id.as_str()).collect();
            let mut children: HashMap<Option<String>, Vec<&ExPage>> = HashMap::new();
            for (p, parent) in pages.iter().zip(parents) {
                // Seiten mit (unerwartet) fehlendem Parent landen auf oberster Ebene.
                let parent = parent.filter(|x| alive.contains(x.as_str()));
                children.entry(parent).or_default().push(p);
            }
            let zip_err = |e: zip::result::ZipError| ApiError::internal(format!("ZIP-Fehler: {e}"));
            let mut ctx = Ctx { zip: ZipWriter::new(Cursor::new(Vec::new())), children, exts: &exts };
            write_level(&mut ctx, None, "", 0).map_err(zip_err)?;
            let mut zip = ctx.zip;
            if !exts.is_empty() {
                let stored = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                zip.add_directory("_assets/", stored).map_err(zip_err)?;
                let mut ids: Vec<_> = exts.iter().collect();
                ids.sort();
                for (id, ext) in ids {
                    match std::fs::read(assets_dir.join(id)) {
                        Ok(data) => {
                            zip.start_file(format!("_assets/{id}.{ext}"), stored).map_err(zip_err)?;
                            zip.write_all(&data)?;
                        }
                        Err(e) => tracing::warn!(%id, error = %e, "asset fehlt beim export"),
                    }
                }
            }
            Ok(zip.finish().map_err(zip_err)?.into_inner())
        })
        .await?;
    let mut res = Response::new(Body::from(bytes));
    let h = res.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/zip"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_static("attachment; filename=\"knowdock-export.zip\""));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_names() {
        assert_eq!(sanitize("a/b:c?"), "a_b_c_");
        assert_eq!(sanitize("  "), "Ohne Titel");
        assert_eq!(sanitize("..."), "Ohne Titel");
        assert_eq!(sanitize("con"), "con_");
        assert_eq!(sanitize("Über.Notiz"), "Über.Notiz");
    }

    #[test]
    fn rewrites_asset_links() {
        let mut exts = HashMap::new();
        exts.insert("0190-ab".to_string(), "png".to_string());
        assert_eq!(
            rewrite_assets("![x](/api/assets/0190-ab) /api/assets/zz", 2, &exts),
            "![x](../../_assets/0190-ab.png) /api/assets/zz"
        );
    }
}
