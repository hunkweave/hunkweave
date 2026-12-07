use std::sync::Arc;
use std::sync::atomic::Ordering;

use axum::extract::{Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use subtle::ConstantTimeEq;

use crate::AppState;

pub const SESSION_COOKIE_PREFIX: &str = "hunkweave_session";

/// Session cookie name for the instance bound to `port`.
pub fn session_cookie_name(port: u16) -> String {
    format!("{SESSION_COOKIE_PREFIX}_{port}")
}

/// Compares two secret strings in constant time over fixed-length BLAKE3 digests
/// and byte lengths, preventing timing side-channels.
pub fn constant_time_eq(provided: &str, expected: &str) -> bool {
    if expected.is_empty() {
        return false;
    }
    let a_digest = blake3::hash(provided.as_bytes());
    let b_digest = blake3::hash(expected.as_bytes());
    let digests_match = a_digest.as_bytes().ct_eq(b_digest.as_bytes());
    let lengths_match = provided
        .len()
        .to_le_bytes()
        .ct_eq(&expected.len().to_le_bytes());
    bool::from(digests_match & lengths_match)
}

/// Middleware enforcing loopback `Host` header validation (DNS rebinding guard)
/// and `Origin` / `Referer` validation on state-changing HTTP methods (CSRF guard).
pub async fn host_and_csrf_middleware(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let headers = req.headers();
    let bound_port = state.bound_port.load(Ordering::Relaxed);
    let dev_origin = state
        .server_config
        .dev_web_url
        .as_deref()
        .and_then(parse_http_origin);

    let Some(host_raw) = single_header_str(headers, header::HOST) else {
        return forbidden("missing, duplicate, or invalid Host header");
    };

    if !is_allowed_host(host_raw, bound_port, dev_origin.as_ref()) {
        return forbidden("forbidden Host header");
    }

    if is_state_changing_method(req.method()) {
        let has_valid_bearer = extract_bearer_token(headers)
            .is_some_and(|token| constant_time_eq(token, &state.api_token));
        if !validate_csrf_headers(headers, bound_port, dev_origin.as_ref(), has_valid_bearer) {
            return forbidden("forbidden or missing Origin/Referer header");
        }
    }

    next.run(req).await
}

/// Middleware protecting `/api/*` endpoints with either the `hunkweave_session_<port>` cookie
/// or `Authorization: Bearer <api_token>` verified in constant time.
pub async fn require_api_auth(
    State(state): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let headers = req.headers();

    let cookie_name = state.session_cookie_name();

    if let Some(cookie_val) = extract_session_cookie(headers, &cookie_name)
        && constant_time_eq(cookie_val, &state.session_cookie)
    {
        return next.run(req).await;
    }

    if let Some(bearer) = extract_bearer_token(headers)
        && constant_time_eq(bearer, &state.api_token)
    {
        return next.run(req).await;
    }

    (StatusCode::UNAUTHORIZED, "unauthorized").into_response()
}

fn forbidden(msg: &'static str) -> Response {
    (StatusCode::FORBIDDEN, msg).into_response()
}

fn is_state_changing_method(method: &Method) -> bool {
    matches!(
        *method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    )
}

fn single_header_str(headers: &HeaderMap<HeaderValue>, name: header::HeaderName) -> Option<&str> {
    let mut iter = headers.get_all(name).iter();
    let first = iter.next()?;
    if iter.next().is_some() {
        return None;
    }
    first.to_str().ok()
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedOrigin {
    scheme: String,
    host: String,
    port: Option<u16>,
}

impl ParsedOrigin {
    fn effective_port(&self) -> u16 {
        self.port.unwrap_or(match self.scheme.as_str() {
            "https" => 443,
            _ => 80,
        })
    }
}

fn is_loopback_hostname(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "[::1]" | "::1"
    )
}

fn parse_host_and_port(authority: &str) -> Option<(String, Option<u16>)> {
    let trimmed = authority.trim();
    if trimmed.is_empty()
        || trimmed.contains('@')
        || trimmed.contains('/')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.chars().any(char::is_whitespace)
    {
        return None;
    }

    if let Some(rest) = trimmed.strip_prefix('[') {
        let close = rest.find(']')?;
        let host = format!("[{}]", &rest[..close]);
        let after = &rest[close + 1..];
        if after.is_empty() {
            return Some((host, None));
        }
        let port_str = after.strip_prefix(':')?;
        let port = port_str.parse::<u16>().ok()?;
        return Some((host, Some(port)));
    }

    match trimmed.rsplit_once(':') {
        Some((host, port_str)) if !host.is_empty() && !host.contains(':') => {
            let port = port_str.parse::<u16>().ok()?;
            Some((host.to_string(), Some(port)))
        }
        _ => Some((trimmed.to_string(), None)),
    }
}

fn parse_http_origin(raw: &str) -> Option<ParsedOrigin> {
    let trimmed = raw.trim();
    if trimmed.eq_ignore_ascii_case("null") || trimmed.is_empty() {
        return None;
    }
    let (scheme_raw, rest) = trimmed.split_once("://")?;
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let (host, port) = parse_host_and_port(authority)?;
    Some(ParsedOrigin {
        scheme,
        host: host.to_ascii_lowercase(),
        port,
    })
}

fn is_allowed_host(host_header: &str, bound_port: u16, dev_origin: Option<&ParsedOrigin>) -> bool {
    let Some((hostname, port)) = parse_host_and_port(host_header) else {
        return false;
    };
    if !is_loopback_hostname(&hostname) {
        return false;
    }
    if bound_port == 0 {
        return true;
    }
    // Treat an omitted port in `Host` as implied HTTP port 80 so `Host: localhost`
    // cannot bypass port checks when the server is bound to a non-80 ephemeral port.
    let effective_port = port.unwrap_or(80);
    effective_port == bound_port
        || dev_origin.is_some_and(|dev| {
            dev.host.eq_ignore_ascii_case(&hostname) && dev.effective_port() == effective_port
        })
}

fn is_allowed_origin(
    origin: &ParsedOrigin,
    bound_port: u16,
    dev_origin: Option<&ParsedOrigin>,
) -> bool {
    if let Some(dev) = dev_origin
        && origin.scheme == dev.scheme
        && origin.host == dev.host
        && origin.effective_port() == dev.effective_port()
    {
        return true;
    }

    if origin.scheme != "http" || !is_loopback_hostname(&origin.host) {
        return false;
    }

    bound_port == 0 || origin.effective_port() == bound_port
}

fn validate_csrf_headers(
    headers: &HeaderMap<HeaderValue>,
    bound_port: u16,
    dev_origin: Option<&ParsedOrigin>,
    has_valid_bearer: bool,
) -> bool {
    if headers.contains_key(header::ORIGIN) {
        let Some(origin_str) = single_header_str(headers, header::ORIGIN) else {
            return false;
        };
        let Some(parsed) = parse_http_origin(origin_str) else {
            return false;
        };
        return is_allowed_origin(&parsed, bound_port, dev_origin);
    }

    if headers.contains_key(header::REFERER) {
        let Some(referer_str) = single_header_str(headers, header::REFERER) else {
            return false;
        };
        let Some(parsed) = parse_http_origin(referer_str) else {
            return false;
        };
        return is_allowed_origin(&parsed, bound_port, dev_origin);
    }

    // `SameSite=Strict` cookies on localhost are shared across ports, so cookie-authenticated
    // browser mutations without `Origin` or `Referer` must be rejected; only valid Bearer clients
    // (CLI/scripts) may omit both headers.
    has_valid_bearer
}

fn extract_session_cookie<'a>(
    headers: &'a HeaderMap<HeaderValue>,
    cookie_name: &str,
) -> Option<&'a str> {
    for val in headers.get_all(header::COOKIE) {
        let Ok(raw) = val.to_str() else {
            continue;
        };
        for pair in raw.split(';') {
            let trimmed = pair.trim();
            if let Some((name, value)) = trimmed.split_once('=')
                && name.trim() == cookie_name
            {
                return Some(value.trim());
            }
        }
    }
    None
}

fn extract_bearer_token(headers: &HeaderMap<HeaderValue>) -> Option<&str> {
    let val = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let trimmed = val.trim();
    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        Some(trimmed[7..].trim())
    } else {
        None
    }
}
