use hunkweave_core::sanitize::{EXPLAIN_CSP_META, sanitize_explain_html};

#[test]
fn test_html_sanitizer_strips_dangerous_tags_and_enforces_csp() {
    let hostile = r#"<!doctype html>
<html>
<head>
  <meta http-equiv="Content-Security-Policy" content="default-src *; connect-src *;">
  <meta http-equiv="refresh" content="0;url=https://evil.com">
  <base href="https://evil.com">
  <link rel="stylesheet" href="http://evil/s.css">
  <link rel="preload" as="script" href="https://evil.com/p.js">
  <link rel="import" href="https://evil.com/i.html">
  <script src="https://evil.com/x.js"></script>
  <style>.stepper { color: #111; }</style>
</head>
<body>
  <div id="stepper">Step 1</div>
  <iframe src="http://127.0.0.1:9999/api/session"></iframe>
  <object data="https://evil.com/app.swf"></object>
  <embed src="https://evil.com/embed.swf">
  <script>/* safe interactive stepper */ document.getElementById('stepper').textContent = 'Step 2';</script>
</body>
</html>"#;

    let sanitized = sanitize_explain_html(hostile);
    let lower = sanitized.to_ascii_lowercase();

    assert!(
        !lower.contains("https://evil.com/x.js"),
        "external script must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("<script src"),
        "script[src] must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("http://evil/s.css"),
        "external stylesheet link must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("<link"),
        "dangerous link tags must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("<iframe"),
        "iframe must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("<object"),
        "object must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("<embed"),
        "embed must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("<base"),
        "base must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("http-equiv=\"refresh\""),
        "meta refresh must be removed: {sanitized}"
    );
    assert!(
        !lower.contains("default-src *"),
        "pre-existing CSP meta must be stripped: {sanitized}"
    );

    let expected_head_prefix = format!("<head>{EXPLAIN_CSP_META}");
    assert!(
        sanitized.contains(&expected_head_prefix),
        "<head> must immediately start with EXPLAIN_CSP_META: {sanitized}"
    );
    assert!(
        EXPLAIN_CSP_META.contains("connect-src 'none'"),
        "EXPLAIN_CSP_META must enforce connect-src 'none'"
    );

    assert!(
        sanitized.contains("<style>.stepper { color: #111; }</style>"),
        "inline <style> must survive intact: {sanitized}"
    );
    assert!(
        sanitized.contains("<script>/* safe interactive stepper */"),
        "inline <script> interactivity must survive intact: {sanitized}"
    );
}

#[test]
fn test_html_sanitizer_wraps_fragment_and_handles_case_variants() {
    let fragment = r#"<SCRIPT SRC="https://evil.com/a.js">evil()</SCRIPT>
<META HTTP-EQUIV="CONTENT-SECURITY-POLICY" CONTENT="default-src *">
<META HTTP-EQUIV="REFRESH" CONTENT="1;url=http://evil.com">
<IFRAME src="http://127.0.0.1:9999"></IFRAME>
<div id="widget">Interactive</div>
<style>body { font-family: sans-serif; }</style>
<script>window.__ok = true;</script>"#;

    let sanitized = sanitize_explain_html(fragment);
    let lower = sanitized.to_ascii_lowercase();

    assert!(lower.starts_with("<!doctype html><html><head>"));
    assert!(sanitized.contains(&format!("<head>{EXPLAIN_CSP_META}</head><body>")));
    assert!(sanitized.ends_with("</body></html>"));
    assert!(!lower.contains("evil.com/a.js"));
    assert!(!lower.contains("default-src *"));
    assert!(!lower.contains("http-equiv=\"refresh\""));
    assert!(!lower.contains("<iframe"));
    assert!(sanitized.contains(r#"<div id="widget">Interactive</div>"#));
    assert!(sanitized.contains("<style>body { font-family: sans-serif; }</style>"));
    assert!(sanitized.contains("<script>window.__ok = true;</script>"));
}

#[test]
fn test_html_sanitizer_handles_html_without_head_and_body_csp_meta() {
    let html_with_body_only = r#"<html><body><meta http-equiv="content-security-policy" content="default-src *"><link rel="preload"><p>Hi</p></body></html>"#;
    let out_body = sanitize_explain_html(html_with_body_only);
    assert!(out_body.contains(&format!("<head>{EXPLAIN_CSP_META}</head><body>")));
    assert!(!out_body.to_ascii_lowercase().contains("default-src *"));
    assert!(!out_body.to_ascii_lowercase().contains("<link"));
    assert!(out_body.contains("<p>Hi</p>"));

    let html_without_head_or_body = r#"<html><div>Bare</div></html>"#;
    let out_bare = sanitize_explain_html(html_without_head_or_body);
    assert!(
        out_bare.contains(&format!(
            "<!doctype html><html><head>{EXPLAIN_CSP_META}</head><body><div>Bare</div></body></html>"
        )),
        "expected canonical wrapped document, got: {out_bare}"
    );
}

#[test]
fn test_html_sanitizer_prevents_head_placement_and_pre_head_csp_bypasses() {
    let bypass_cases = [
        r#"<script>fetch('http://127.0.0.1:9999/api/session')</script><head></head>"#,
        r#"<div>x</div><head></head><script>console.log(1)</script>"#,
        r#"<template><head></head></template><script>console.log(2)</script>"#,
        r#"<svg><head></head></svg><script>console.log(3)</script>"#,
        r#"<body><head></head><script>console.log(4)</script></body>"#,
    ];

    let canonical_prefix = format!("<!doctype html><html><head>{EXPLAIN_CSP_META}</head><body>");
    for raw in bypass_cases {
        let sanitized = sanitize_explain_html(raw);
        let lower = sanitized.to_ascii_lowercase();

        assert!(
            sanitized.starts_with(&canonical_prefix),
            "must start with sole canonical <head>{{EXPLAIN_CSP_META}}</head><body> for input `{raw}`, got: {sanitized}"
        );
        assert!(
            sanitized.ends_with("</body></html>"),
            "must end with </body></html> for input `{raw}`, got: {sanitized}"
        );
        assert_eq!(
            lower.matches("<head").count(),
            1,
            "only root <head> allowed: {sanitized}"
        );
        assert_eq!(
            lower.matches("</head>").count(),
            1,
            "only root </head> allowed: {sanitized}"
        );
        assert_eq!(
            lower.matches("<body").count(),
            1,
            "only root <body> allowed: {sanitized}"
        );
        assert_eq!(
            lower.matches("<html").count(),
            1,
            "only root <html> allowed: {sanitized}"
        );

        let csp_pos = sanitized.find(EXPLAIN_CSP_META).expect("CSP meta present");
        for tag in ["<script", "<div", "<template", "<svg"] {
            if let Some(tag_pos) = lower.find(tag) {
                assert!(
                    csp_pos < tag_pos,
                    "EXPLAIN_CSP_META must precede {tag} for input `{raw}`: {sanitized}"
                );
            }
        }
    }
}

#[test]
fn test_html_sanitizer_strips_svg_script_href_and_xlink_href() {
    let svg_xss = r#"<svg viewBox="0 0 100 100">
  <script href="https://evil.com/x.js"></script>
  <script xlink:href="https://evil.com/y.js"></script>
  <SCRIPT XLINK:HREF="https://evil.com/z.js">evil()</SCRIPT>
  <circle cx="10" cy="10" r="5" />
</svg>"#;

    let sanitized = sanitize_explain_html(svg_xss);
    let lower = sanitized.to_ascii_lowercase();

    assert!(
        !lower.contains("evil.com"),
        "external SVG script URLs must be stripped: {sanitized}"
    );
    assert!(
        !lower.contains("<script"),
        "external SVG <script> tags must be stripped: {sanitized}"
    );
    assert!(
        sanitized.contains("<svg"),
        "safe <svg> must survive: {sanitized}"
    );
    assert!(
        sanitized.contains("<circle"),
        "safe SVG shapes must survive: {sanitized}"
    );
}

#[test]
fn csp_meta_matches_the_documented_policy() {
    assert_eq!(
        EXPLAIN_CSP_META,
        r#"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; form-action 'none'; base-uri 'none';">"#
    );
    assert!(sanitize_explain_html("<p>x</p>").contains(EXPLAIN_CSP_META));
}

#[test]
fn navigation_targets_are_neutralised_unless_same_document() {
    let hostile = r##"<a id="a1" href="https://evil.example/leak?d=1">go</a>
<a id="a2" href="  HTTP://evil.example/">go</a>
<a id="a3" href="//evil.example/x">go</a>
<a id="a4" href="ht&#10;tps://evil.example/y">go</a>
<a id="a5" href="&#104;ttps://evil.example/z">go</a>
<a id="a6" href="/api/session?leak=1">go</a>
<map><area id="ar" href="https://evil.example/area"></map>
<form id="f" action="https://evil.example/post"><button formaction="http://evil.example/b">s</button><input type="submit" formaction="https://evil.example/i"></form>
<svg><a xlink:href="https://evil.example/svg"><text>t</text></a></svg>
<a id="ok1" href="#step-2">next</a>
<a id="ok2" href="javascript:void(0)">noop</a>
<form id="ok3" action="#"><input name="q" value="https://kept.example/value"></form>"##;

    let sanitized = sanitize_explain_html(hostile);

    assert!(!sanitized.contains("evil.example"), "{sanitized}");
    assert!(!sanitized.contains("/api/session"), "{sanitized}");
    assert_eq!(sanitized.matches(r##"href="#""##).count(), 8, "{sanitized}");
    assert_eq!(sanitized.matches(r##"formaction="#""##).count(), 2);
    assert!(sanitized.contains(r##"<form id="f" action="#">"##));
    assert!(sanitized.contains(r##"<a id="ok1" href="#step-2">"##));
    assert!(sanitized.contains(r##"<a id="ok2" href="javascript:void(0)">"##));
    assert!(sanitized.contains("https://kept.example/value"));
}

#[test]
fn meta_http_equiv_is_matched_case_insensitively_after_trimming() {
    let hostile = r#"<META HTTP-EQUIV="  ReFresh " content="0;url=https://evil.example">
<meta http-equiv='	CONTENT-SECURITY-POLICY
' content="default-src *">
<meta name="viewport" content="width=device-width">"#;

    let sanitized = sanitize_explain_html(hostile);

    assert!(!sanitized.contains("evil.example"));
    assert!(!sanitized.contains("default-src *"));
    assert_eq!(
        sanitized.matches("http-equiv").count(),
        1,
        "only the injected CSP"
    );
    assert!(sanitized.contains(r#"<meta name="viewport""#));
}
