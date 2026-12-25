use lol_html::html_content::Element;
use lol_html::{Settings, doctype, element, rewrite_str};

/// Strict Content-Security-Policy meta tag injected as the sole element inside the root `<head>`
/// for sandboxed Explain Selection HTML widgets.
pub const EXPLAIN_CSP_META: &str = r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none';">"#;

/// Sanitizes AI-generated HTML for safe `null`-origin `<iframe sandbox="allow-scripts">` rendering.
///
/// Uses `lol_html` to structurally strip external/embed/navigation tags (`<script src=...>`,
/// SVG `<script href=...>` / `<script xlink:href=...>`, `<link ...>` with `href` or dangerous
/// `rel` such as `stylesheet`/`preload`/`import`, `<iframe>`, `<object>`, `<embed>`, `<base>`,
/// `<meta http-equiv="refresh">`, and any pre-existing `<meta http-equiv="content-security-policy">`),
/// rewrites every `<a>`/`<area>`/`<form>` (and `formaction`) target that is not a same-document
/// `#fragment` or `javascript:` URL to `#`,
/// unwraps all caller-supplied `<!doctype>`, `<html>`, `<head>`, and `<body>` wrapper tags so no
/// pre-`<head>` or nested `<head>` structure can misplace CSP, preserves safe inline `<style>` and
/// inline `<script>` widgets, and wraps the result in a canonical HTML5 document whose sole `<head>`
/// begins with `EXPLAIN_CSP_META`.
pub fn sanitize_explain_html(raw_html: &str) -> String {
    let Ok(sanitized_body) = rewrite_str(
        raw_html,
        Settings {
            document_content_handlers: vec![doctype!(|d| {
                d.remove();
                Ok(())
            })],
            element_content_handlers: vec![
                element!("script", |el| {
                    if el.has_attribute("src")
                        || el.has_attribute("href")
                        || el.has_attribute("xlink:href")
                    {
                        el.remove();
                    }
                    Ok(())
                }),
                element!("link", |el| {
                    if is_dangerous_link(el) {
                        el.remove();
                    }
                    Ok(())
                }),
                element!("iframe, object, embed, base", |el| {
                    el.remove();
                    Ok(())
                }),
                element!("meta", |el| {
                    if let Some(equiv) = el.get_attribute("http-equiv") {
                        let normalized = equiv.trim().to_ascii_lowercase();
                        if normalized == "refresh" || normalized == "content-security-policy" {
                            el.remove();
                        }
                    }
                    Ok(())
                }),
                element!("a, area, form, button, input", |el| {
                    for attr in ["href", "xlink:href", "action", "formaction"] {
                        if el.get_attribute(attr).is_some_and(|v| !is_local_target(&v)) {
                            el.set_attribute(attr, "#")?;
                        }
                    }
                    Ok(())
                }),
                element!("html, head, body", |el| {
                    el.remove_and_keep_content();
                    Ok(())
                }),
            ],
            ..Settings::new()
        },
    ) else {
        return format!("<!doctype html><html><head>{EXPLAIN_CSP_META}</head><body></body></html>");
    };

    format!(
        "<!doctype html><html><head>{EXPLAIN_CSP_META}</head><body>{}</body></html>",
        sanitized_body.trim()
    )
}

// Allow-list, not a scheme block-list: attribute values arrive entity-encoded (`&#104;ttps:`),
// and relative URLs would navigate the frame to the embedding server.
fn is_local_target(value: &str) -> bool {
    let trimmed = value.trim_start_matches(|c: char| c <= ' ');
    trimmed.is_empty()
        || trimmed.starts_with('#')
        || trimmed
            .get(..11)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("javascript:"))
}

fn is_dangerous_link(el: &Element<'_, '_>) -> bool {
    if el.has_attribute("href") {
        return true;
    }
    if let Some(rel) = el.get_attribute("rel") {
        return rel.split_ascii_whitespace().any(|token| {
            matches!(
                token.to_ascii_lowercase().as_str(),
                "stylesheet"
                    | "preload"
                    | "import"
                    | "modulepreload"
                    | "prefetch"
                    | "preconnect"
                    | "dns-prefetch"
            )
        });
    }
    false
}
