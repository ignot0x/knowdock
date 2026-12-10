//! Auslieferung des eingebetteten Frontends (`web/dist`) inkl. vorkomprimierter Varianten.

use axum::body::Body;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use rust_embed::RustEmbed;

#[derive(RustEmbed)]
#[folder = "../web/dist"]
#[allow_missing = true]
struct Dist;

fn accepts(headers: &HeaderMap, enc: &str) -> bool {
    headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(
        |part| {
            let mut it = part.split(';');
            let name = it.next().unwrap_or("").trim();
            let q_zero =
                it.any(|p| p.trim().strip_prefix("q=").and_then(|q| q.trim().parse::<f32>().ok()) == Some(0.0));
            name.eq_ignore_ascii_case(enc) && !q_zero
        },
    )
}

fn cache_control(path: &str) -> &'static str {
    if path.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        // index.html, sw.js, manifest.webmanifest und alles andere: immer revalidieren (ETag)
        "no-cache"
    }
}

pub async fn serve(method: Method, uri: Uri, headers: HeaderMap) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    let mut path = uri.path().trim_start_matches('/').to_string();
    if path.is_empty() || path.ends_with('/') {
        path.push_str("index.html");
    }
    if Dist::get(&path).is_none() {
        let last = path.rsplit('/').next().unwrap_or("");
        if last.contains('.') {
            return (StatusCode::NOT_FOUND, "Not Found").into_response();
        }
        path = "index.html".into();
    }

    let mut encoding = None;
    let mut file = None;
    for (enc, ext) in [("br", "br"), ("gzip", "gz")] {
        if accepts(&headers, enc)
            && let Some(f) = Dist::get(&format!("{path}.{ext}"))
        {
            encoding = Some(enc);
            file = Some(f);
            break;
        }
    }
    let file = match file.or_else(|| Dist::get(&path)) {
        Some(f) => f,
        None => return (StatusCode::NOT_FOUND, "Frontend nicht gebaut (web/dist fehlt)").into_response(),
    };

    let hash = file.metadata.sha256_hash();
    let mut etag = String::with_capacity(20);
    etag.push('"');
    for b in &hash[..8] {
        etag.push_str(&format!("{b:02x}"));
    }
    if let Some(enc) = encoding {
        etag.push('-');
        etag.push_str(enc);
    }
    etag.push('"');

    let mut res = if headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim().trim_start_matches("W/") == etag))
    {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        let mut r = Response::new(Body::from(file.data.into_owned()));
        let mime = mime_guess::from_path(&path).first_or_octet_stream();
        if let Ok(v) = HeaderValue::from_str(mime.as_ref()) {
            r.headers_mut().insert(header::CONTENT_TYPE, v);
        }
        if let Some(enc) = encoding {
            r.headers_mut().insert(header::CONTENT_ENCODING, HeaderValue::from_static(enc));
        }
        r
    };
    let h = res.headers_mut();
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control(&path)));
    h.insert(header::VARY, HeaderValue::from_static("Accept-Encoding"));
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, v);
    }
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    res
}
