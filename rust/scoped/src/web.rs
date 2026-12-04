//! HTTP side: /ws upgrade, /state.json, /status.json, /export.csv and static files from web/.
use crate::hub::{ws_session, Shared};
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

pub fn router(sh: Arc<Shared>) -> Router {
    Router::new().route("/ws", get(ws_route)).fallback(http_route).with_state(sh)
}

/// Host name of a Host header value (`name`, `name:port`, `[v6]`, `[v6]:port`), lower case.
fn host_name(h: &str) -> String {
    let n = if let Some(r) = h.strip_prefix('[') { r.split_once(']').map_or("", |(a, _)| a) } else { h.rsplit_once(':').map_or(h, |(n, _)| n) };
    n.trim_end_matches('.').to_ascii_lowercase()
}

/// DNS-rebinding guard: a page from evil.com that re-resolves its name to 127.0.0.1 sends `Host: evil.com`
/// (and a matching Origin), so Origin == Host alone does not stop it. Accept only Host names that cannot be
/// a public DNS name an attacker controls: IP literals, `localhost`, one-label names (the PC / Pi host name),
/// `*.local` (mDNS), or a name given with `--allow-host`.
fn host_ok(h: &HeaderMap, allow: &[String]) -> bool {
    let Some(v) = h.get(header::HOST) else { return true }; // HTTP/1.1 clients always send it; no Host = not a browser
    let Ok(v) = v.to_str() else { return false };
    let n = host_name(v);
    if n.is_empty() {
        return false;
    }
    n.parse::<std::net::IpAddr>().is_ok()
        || n == "localhost"
        || n.ends_with(".localhost")
        || !n.contains('.')
        || n.ends_with(".local")
        || allow.iter().any(|a| *a == n || a.eq_ignore_ascii_case(v))
}

/// Origin authority must equal Host (blocks cross-site WebSocket hijacking); no Origin = non-browser client.
fn origin_ok(h: &HeaderMap) -> bool {
    let Some(o) = h.get(header::ORIGIN) else { return true };
    let o = o.to_str().unwrap_or("");
    let auth = o.split_once("://").map_or(o, |(_, r)| r).trim_end_matches('/');
    let host = h.get(header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
    !host.is_empty() && auth.eq_ignore_ascii_case(host)
}

fn esc(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

async fn ws_route(State(sh): State<Arc<Shared>>, ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !origin_ok(&headers) {
        return reply(StatusCode::FORBIDDEN, "text/plain", b"forbidden origin\n".to_vec(), None);
    }
    if !host_ok(&headers, &sh.args.allow_hosts) {
        return reply(StatusCode::FORBIDDEN, "text/plain", "forbidden host (DNS rebinding?); use the IP address or start scoped with --allow-host NAME\n".as_bytes().to_vec(), None);
    }
    ws.max_message_size(65536).max_frame_size(65536).on_upgrade(move |s| ws_session(sh, s, peer))
}

fn reply(code: StatusCode, ctype: &str, body: Vec<u8>, extra: Option<(&'static str, &'static str)>) -> Response {
    let mut r = (code, body).into_response();
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, ctype.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    if let Some((k, v)) = extra {
        h.insert(k, v.parse().unwrap());
    }
    r
}

pub fn mime(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if !path.contains('.') {
        return "application/octet-stream";
    }
    match ext.as_str() {
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "js" | "mjs" => "text/javascript",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/vnd.microsoft.icon",
        "webmanifest" => "application/manifest+json",
        "xml" => "text/xml",
        "txt" => "text/plain",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "wasm" => "application/wasm",
        "map" => "application/json",
        "pdf" => "application/pdf",
        "mp3" => "audio/mpeg",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

fn with_charset(ct: &str) -> String {
    if ct.starts_with("text/") || ct == "application/javascript" || ct == "application/json" {
        format!("{}; charset=utf-8", ct)
    } else {
        ct.to_string()
    }
}

async fn http_route(State(sh): State<Arc<Shared>>, uri: Uri) -> Response {
    let path = percent_encoding::percent_decode_str(uri.path()).decode_utf8_lossy().into_owned();
    match path.as_str() {
        "/state.json" => {
            let b = sh.hub().state_msg().into_bytes();
            reply(StatusCode::OK, "application/json", b, None)
        }
        "/status.json" => {
            let b = sh.hub().status_msg().into_bytes();
            reply(StatusCode::OK, "application/json", b, None)
        }
        "/export.csv" => {
            // snapshot under the mutex, text built outside of it
            let job = sh.hub().export_job();
            let b = match job {
                None => None,
                Some(j) => tokio::task::spawn_blocking(move || j.render()).await.ok(),
            };
            match b {
                None => reply(StatusCode::SERVICE_UNAVAILABLE, "text/plain; charset=utf-8", b"no frame yet\n".to_vec(), None),
                Some(b) => reply(StatusCode::OK, "text/csv; charset=utf-8", b,
                    Some(("content-disposition", "attachment; filename=\"to1112.csv\""))),
            }
        }
        "/rec/list.json" => {
            let dir = sh.hub().rec_dir();
            let v = tokio::task::spawn_blocking(move || crate::rec::list(&dir)).await.unwrap_or(serde_json::Value::Null);
            reply(StatusCode::OK, "application/json", v.to_string().into_bytes(), None)
        }
        p if p.starts_with("/rec/") => rec_file(&sh, &p[5..]).await,
        _ => static_file(&sh.args.web, &path),
    }
}

/// blocking writer that forwards ~256 KiB blocks into an HTTP body (back-pressure through the bounded channel)
struct ChanW {
    tx: tokio::sync::mpsc::Sender<Result<Vec<u8>, std::io::Error>>,
    buf: Vec<u8>,
}

impl std::io::Write for ChanW {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.buf.extend_from_slice(b);
        if self.buf.len() >= 256 * 1024 {
            self.flush()?;
        }
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        if self.buf.is_empty() {
            return Ok(());
        }
        let v = std::mem::take(&mut self.buf);
        self.tx.blocking_send(Ok(v)).map_err(|_| std::io::Error::new(std::io::ErrorKind::BrokenPipe, "client gone"))
    }
}

fn body_from(rx: tokio::sync::mpsc::Receiver<Result<Vec<u8>, std::io::Error>>) -> axum::body::Body {
    axum::body::Body::from_stream(futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|v| (v, rx)) }))
}

/// `/rec/<id>.to1r` (file as stored), `/rec/<id>.csv` (volts in at most ~100 000 rows) and `/rec/<id>.full.csv` (every sample);
/// CSVs are built on the fly from the file, never under the hub mutex
async fn rec_file(sh: &Arc<Shared>, name: &str) -> Response {
    let nf = || reply(StatusCode::NOT_FOUND, "text/plain; charset=utf-8", "запись не найдена\n".as_bytes().to_vec(), None);
    let (id, csv, full) = match (name.strip_suffix(".to1r"), name.strip_suffix(".full.csv"), name.strip_suffix(".csv")) {
        (Some(id), _, _) => (id, false, false),
        (_, Some(id), _) => (id, true, true),
        (_, _, Some(id)) => (id, true, false),
        _ => return nf(),
    };
    if !crate::rec::valid_id(id) {
        return nf();
    }
    let path = crate::rec::path_of(&sh.hub().rec_dir(), id);
    let Ok(meta) = std::fs::metadata(&path) else { return nf() };
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Vec<u8>, std::io::Error>>(4);
    let fname = format!("attachment; filename=\"{}.{}\"", id, if full { "full.csv" } else if csv { "csv" } else { "to1r" });
    tokio::task::spawn_blocking(move || {
        let mut w = ChanW { tx: tx.clone(), buf: Vec::new() };
        let r = (|| -> std::io::Result<()> {
            use std::io::{Read, Write};
            if csv {
                let h = crate::rec::read_header(&path)?;
                let bucket = if full { 1 } else { crate::rec::csv_bucket(&h) };
                w.write_all(crate::rec::csv_preamble(&h, bucket).as_bytes())?;
                let f = std::fs::File::open(&path)?;
                if bucket > 1 { crate::rec::write_csv_light(f, &mut w, bucket)? } else { crate::rec::write_csv(f, &mut w)? }
            } else {
                let mut f = std::fs::File::open(&path)?;
                let mut b = vec![0u8; 256 * 1024];
                loop {
                    let n = f.read(&mut b)?;
                    if n == 0 {
                        break;
                    }
                    w.write_all(&b[..n])?;
                }
            }
            w.flush()
        })();
        if let Err(e) = r {
            let _ = tx.blocking_send(Err(e)); // aborts the body: the client sees a truncated download, not a "complete" one
        }
    });
    let mut r = Response::new(body_from(rx));
    let h = r.headers_mut();
    h.insert(header::CONTENT_TYPE, if csv { "text/csv; charset=utf-8" } else { "application/octet-stream" }.parse().unwrap());
    h.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    h.insert(header::CONTENT_DISPOSITION, fname.parse().unwrap());
    if !csv {
        h.insert(header::CONTENT_LENGTH, meta.len().to_string().parse().unwrap());
    }
    r
}

fn static_file(web: &str, path: &str) -> Response {
    let root = match std::fs::canonicalize(web) {
        Ok(r) => r,
        Err(_) => PathBuf::from(web),
    };
    let rel = path.trim_start_matches('/');
    let mut full = root.join(rel);
    // realpath traversal check
    let real = std::fs::canonicalize(&full).unwrap_or_else(|_| lexical(&full));
    if real != root && !real.starts_with(&root) {
        return reply(StatusCode::FORBIDDEN, "text/plain", b"forbidden\n".to_vec(), None);
    }
    if full.is_dir() {
        let idx = full.join("index.html");
        if !idx.is_file() {
            let mut names: Vec<String> = std::fs::read_dir(&full)
                .map(|d| d.filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect())
                .unwrap_or_default();
            names.sort();
            let li: String = names.iter().map(|n| format!("<li><a href=\"/{}\">{}</a></li>", percent_encoding::utf8_percent_encode(n, percent_encoding::NON_ALPHANUMERIC), esc(n))).collect();
            let body = format!("<!doctype html><meta charset=utf-8><title>TO1112</title><p>scoped.py: no index.html in web/ yet. WebSocket at /ws.</p><ul>{}</ul>", li);
            return reply(StatusCode::OK, "text/html; charset=utf-8", body.into_bytes(), None);
        }
        full = idx;
    }
    match std::fs::read(&full) {
        Ok(b) if full.is_file() => {
            let ct = with_charset(mime(&full.to_string_lossy()));
            reply(StatusCode::OK, &ct, b, None)
        }
        _ => reply(StatusCode::NOT_FOUND, "text/plain", b"not found\n".to_vec(), None),
    }
}

fn lexical(p: &std::path::Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            c => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    fn hm(o: Option<&str>, h: &str) -> HeaderMap {
        let mut m = HeaderMap::new();
        m.insert(header::HOST, h.parse().unwrap());
        if let Some(o) = o {
            m.insert(header::ORIGIN, o.parse().unwrap());
        }
        m
    }
    #[test]
    fn origin() {
        assert!(origin_ok(&hm(None, "10.0.0.1:8090")));
        assert!(origin_ok(&hm(Some("http://10.0.0.1:8090"), "10.0.0.1:8090")));
        assert!(!origin_ok(&hm(Some("http://evil.com"), "10.0.0.1:8090")));
        assert!(!origin_ok(&hm(Some("http://10.0.0.1:8091"), "10.0.0.1:8090")));
    }
    #[test]
    fn host_names() {
        let ok = |h: &str, a: &[&str]| host_ok(&hm(None, h), &a.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        for h in ["127.0.0.1:8090", "localhost:8090", "LOCALHOST", "[::1]:8090", "10.0.0.5", "mypc:8090", "scope.local:8090", "a.localhost", "localhost.:8090"] {
            assert!(ok(h, &[]), "{}", h);
        }
        for h in ["evil.com", "evil.com:8090", "scope.example.org:8090", "127.0.0.1.evil.com", "localhost.evil.com", ":8090", "[::1"] {
            assert!(!ok(h, &[]), "{}", h);
        }
        assert!(ok("scope.example.org:8090", &["scope.example.org"]));
        assert!(!ok("evil.com", &["scope.example.org"]));
        // the rebinding case: Origin == Host passes origin_ok, host_ok stops it
        let m = hm(Some("http://evil.com:8090"), "evil.com:8090");
        assert!(origin_ok(&m) && !host_ok(&m, &[]));
        assert!(host_ok(&HeaderMap::new(), &[]));
    }
    #[test]
    fn escape() {
        assert_eq!(esc("<b>\"'&"), "&lt;b&gt;&quot;&#39;&amp;");
    }
}
