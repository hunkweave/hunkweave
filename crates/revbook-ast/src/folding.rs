//! Structural code-folding range extraction (tree-sitter AST for Rust/TS/JS + heuristic fallback).

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tree_sitter::{Node, Parser};

/// A 1-based inclusive foldable code block (`end_line > start_line`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FoldRange {
    pub start_line: usize,
    pub end_line: usize,
    /// One of `"function"`, `"class"`, `"control"`, `"imports"`, `"comment"`, or `"block"`.
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

/// Extracts structural fold ranges for `source`, returning `(ranges, source_kind)` where
/// `source_kind` is `"ast"` (tree-sitter) or `"heuristic"` (indentation / brace fallback).
pub fn extract_fold_ranges(rel_path: &str, source: &str) -> (Vec<FoldRange>, &'static str) {
    if source.is_empty() {
        return (Vec::new(), "heuristic");
    }
    let ext = rel_path
        .rsplit('.')
        .next()
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();

    let (raw, kind) = match ext.as_str() {
        "rs" => (extract_ts_folds(source, tree_sitter_rust::LANGUAGE.into(), true), "ast"),
        "ts" => (
            extract_ts_folds(source, tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), false),
            "ast",
        ),
        "tsx" => (
            extract_ts_folds(source, tree_sitter_typescript::LANGUAGE_TSX.into(), false),
            "ast",
        ),
        "js" | "jsx" | "mjs" | "cjs" => (
            extract_ts_folds(source, tree_sitter_javascript::LANGUAGE.into(), false),
            "ast",
        ),
        "py" | "yml" | "yaml" | "rb" => (extract_indent_folds(source, &ext), "heuristic"),
        _ => (extract_brace_folds(source), "heuristic"),
    };

    (dedup_and_sort(raw), kind)
}

fn kind_priority(kind: &str) -> u8 {
    match kind {
        "imports" => 5,
        "class" => 4,
        "function" => 4,
        "control" => 3,
        "block" => 2,
        "comment" => 1,
        _ => 0,
    }
}

fn dedup_and_sort(ranges: Vec<FoldRange>) -> Vec<FoldRange> {
    let mut by_start: BTreeMap<usize, FoldRange> = BTreeMap::new();
    for r in ranges {
        if r.start_line == 0 || r.end_line <= r.start_line {
            continue;
        }
        match by_start.get(&r.start_line) {
            Some(existing) => {
                let existing_span = existing.end_line - existing.start_line;
                let new_span = r.end_line - r.start_line;
                let replace = kind_priority(&r.kind) > kind_priority(&existing.kind)
                    || (kind_priority(&r.kind) == kind_priority(&existing.kind)
                        && new_span > existing_span);
                if replace {
                    by_start.insert(r.start_line, r);
                }
            }
            None => {
                by_start.insert(r.start_line, r);
            }
        }
    }
    by_start.into_values().collect()
}

fn extract_ts_folds(
    source: &str,
    language: tree_sitter::Language,
    is_rust: bool,
) -> Vec<FoldRange> {
    let mut parser = Parser::new();
    if parser.set_language(&language).is_err() {
        return Vec::new();
    }
    let Some(tree) = parser.parse(source, None) else {
        return Vec::new();
    };
    let lines: Vec<&str> = source.lines().collect();
    let mut out = Vec::new();
    walk_ts_node(tree.root_node(), &lines, is_rust, &mut out);
    collect_import_groups(tree.root_node(), is_rust, &mut out);
    out
}

fn classify_ts_kind(kind: &str) -> Option<&'static str> {
    match kind {
        "function_item"
        | "function_declaration"
        | "method_definition"
        | "method_signature"
        | "generator_function_declaration"
        | "arrow_function"
        | "function_expression"
        | "closure_expression" => Some("function"),
        "struct_item"
        | "enum_item"
        | "impl_item"
        | "trait_item"
        | "mod_item"
        | "class_declaration"
        | "class"
        | "interface_declaration"
        | "type_alias_declaration"
        | "enum_declaration" => Some("class"),
        "if_expression"
        | "if_statement"
        | "for_expression"
        | "for_statement"
        | "for_in_statement"
        | "while_expression"
        | "while_statement"
        | "loop_expression"
        | "match_expression"
        | "switch_statement"
        | "try_statement"
        | "catch_clause"
        | "else_clause"
        | "do_statement" => Some("control"),
        "block_comment" | "comment" => Some("comment"),
        _ => None,
    }
}

fn walk_ts_node(node: Node<'_>, lines: &[&str], _is_rust: bool, out: &mut Vec<FoldRange>) {
    if let Some(fold_kind) = classify_ts_kind(node.kind()) {
        let start_line = node.start_position().row + 1;
        let end_line = node.end_position().row + 1;
        if end_line > start_line {
            let label = lines
                .get(start_line - 1)
                .map(|l| l.trim().chars().take(60).collect::<String>());
            out.push(FoldRange {
                start_line,
                end_line,
                kind: fold_kind.to_string(),
                label,
            });
        }
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        // Avoid duplicating `else {` nested inside `if` if on same line; keep separate lines.
        if child.kind() == "use_declaration" || child.kind() == "import_statement" {
            continue;
        }
        walk_ts_node(child, lines, _is_rust, out);
    }
}

fn collect_import_groups(root: Node<'_>, is_rust: bool, out: &mut Vec<FoldRange>) {
    let target_kind = if is_rust {
        "use_declaration"
    } else {
        "import_statement"
    };
    let mut cursor = root.walk();
    let mut run_start: Option<usize> = None;
    let mut run_end: usize = 0;

    let flush = |start: &mut Option<usize>, end: usize, out: &mut Vec<FoldRange>| {
        if let Some(s) = start.take()
            && end >= s + 2
        {
            out.push(FoldRange {
                start_line: s,
                end_line: end,
                kind: "imports".to_string(),
                label: Some("imports".to_string()),
            });
        }
    };

    for child in root.named_children(&mut cursor) {
        if child.kind() == target_kind {
            let s = child.start_position().row + 1;
            let e = child.end_position().row + 1;
            match run_start {
                Some(_) if s <= run_end + 1 => {
                    run_end = run_end.max(e);
                }
                _ => {
                    flush(&mut run_start, run_end, out);
                    run_start = Some(s);
                    run_end = e;
                }
            }
        } else {
            flush(&mut run_start, run_end, out);
        }
    }
    flush(&mut run_start, run_end, out);
}

fn classify_header_line(trimmed: &str) -> &'static str {
    let head = trimmed.trim_start_matches('}').trim();
    if starts_with_keyword(head, "if")
        || starts_with_keyword(head, "else")
        || starts_with_keyword(head, "for")
        || starts_with_keyword(head, "while")
        || starts_with_keyword(head, "switch")
        || starts_with_keyword(head, "try")
        || starts_with_keyword(head, "catch")
        || starts_with_keyword(head, "finally")
        || starts_with_keyword(head, "match")
        || starts_with_keyword(head, "when")
        || starts_with_keyword(head, "do")
    {
        "control"
    } else if starts_with_keyword(head, "class")
        || starts_with_keyword(head, "interface")
        || starts_with_keyword(head, "struct")
        || starts_with_keyword(head, "enum")
        || starts_with_keyword(head, "object")
        || starts_with_keyword(head, "trait")
        || starts_with_keyword(head, "module")
        || head.contains(" class ")
        || head.contains(" interface ")
        || head.contains(" enum ")
    {
        "class"
    } else if starts_with_keyword(head, "fn")
        || starts_with_keyword(head, "func")
        || starts_with_keyword(head, "fun")
        || starts_with_keyword(head, "def")
        || starts_with_keyword(head, "public")
        || starts_with_keyword(head, "private")
        || starts_with_keyword(head, "protected")
        || starts_with_keyword(head, "static")
        || starts_with_keyword(head, "override")
        || starts_with_keyword(head, "suspend")
    {
        "function"
    } else {
        "block"
    }
}

fn starts_with_keyword(text: &str, kw: &str) -> bool {
    if let Some(rest) = text.strip_prefix(kw) {
        rest.is_empty()
            || !rest
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
    } else {
        false
    }
}

fn extract_brace_folds(source: &str) -> Vec<FoldRange> {
    let lines: Vec<&str> = source.lines().collect();
    let mut stack: Vec<(usize, String, String)> = Vec::new();
    let mut out = Vec::new();
    let mut in_block_comment = false;

    for (row, line) in lines.iter().enumerate() {
        let line_no = row + 1;
        let bytes = line.as_bytes();
        let mut i = 0usize;
        let mut in_str: Option<u8> = None;
        let mut escaped = false;

        while i < bytes.len() {
            let b = bytes[i];
            if in_block_comment {
                if b == b'*' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
                    in_block_comment = false;
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }
            if let Some(q) = in_str {
                if escaped {
                    escaped = false;
                } else if b == b'\\' {
                    escaped = true;
                } else if b == q {
                    in_str = None;
                }
                i += 1;
                continue;
            }
            if b == b'/' && i + 1 < bytes.len() {
                if bytes[i + 1] == b'/' {
                    break;
                }
                if bytes[i + 1] == b'*' {
                    in_block_comment = true;
                    i += 2;
                    continue;
                }
            }
            if b == b'"' || b == b'\'' || b == b'`' {
                in_str = Some(b);
                i += 1;
                continue;
            }
            if b == b'{' {
                let trimmed = line.trim();
                let kind = classify_header_line(trimmed).to_string();
                let label = trimmed.chars().take(60).collect::<String>();
                stack.push((line_no, kind, label));
            } else if b == b'}'
                && let Some((start_line, kind, label)) = stack.pop()
                && line_no > start_line
            {
                out.push(FoldRange {
                    start_line,
                    end_line: line_no,
                    kind,
                    label: Some(label),
                });
            }
            i += 1;
        }
    }
    out
}

fn leading_indent(line: &str) -> usize {
    line.chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .map(|c| if c == '\t' { 4 } else { 1 })
        .sum()
}

fn extract_indent_folds(source: &str, ext: &str) -> Vec<FoldRange> {
    let mut out = Vec::new();
    let is_yaml = ext == "yml" || ext == "yaml";
    // Monotonic indent stack: (start_line_idx, base_indent, kind, label) — O(n) single pass.
    let mut stack: Vec<(usize, usize, String, String)> = Vec::new();
    let mut last_code_line = 0usize;

    for (i, line) in source.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = leading_indent(line);
        while let Some((_, base_indent, _, _)) = stack.last() {
            if indent <= *base_indent {
                let (start_idx, _, kind, label) = stack.pop().unwrap();
                if last_code_line > start_idx {
                    out.push(FoldRange {
                        start_line: start_idx + 1,
                        end_line: last_code_line + 1,
                        kind,
                        label: Some(label),
                    });
                }
            } else {
                break;
            }
        }
        last_code_line = i;

        let is_header = if is_yaml {
            trimmed.ends_with(':')
        } else {
            trimmed.ends_with(':')
                && (starts_with_keyword(trimmed, "def")
                    || starts_with_keyword(trimmed, "async")
                    || starts_with_keyword(trimmed, "class")
                    || starts_with_keyword(trimmed, "if")
                    || starts_with_keyword(trimmed, "elif")
                    || starts_with_keyword(trimmed, "else")
                    || starts_with_keyword(trimmed, "for")
                    || starts_with_keyword(trimmed, "while")
                    || starts_with_keyword(trimmed, "try")
                    || starts_with_keyword(trimmed, "except")
                    || starts_with_keyword(trimmed, "finally")
                    || starts_with_keyword(trimmed, "with")
                    || starts_with_keyword(trimmed, "match")
                    || starts_with_keyword(trimmed, "case"))
        };
        if is_header {
            let kind = if is_yaml {
                "block".to_string()
            } else {
                classify_header_line(trimmed).to_string()
            };
            stack.push((i, indent, kind, trimmed.chars().take(60).collect()));
        }
    }

    while let Some((start_idx, _, kind, label)) = stack.pop() {
        if last_code_line > start_idx {
            out.push(FoldRange {
                start_line: start_idx + 1,
                end_line: last_code_line + 1,
                kind,
                label: Some(label),
            });
        }
    }
    out.sort_by_key(|r| (r.start_line, r.end_line));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_rust_nested_if_for_match_fn_and_imports() {
        let src = r#"use std::fs;
use std::io;
use std::path::Path;

pub fn process(items: &[i32]) -> i32 {
    let mut sum = 0;
    for item in items {
        if *item > 0 {
            sum += match item {
                1 => 1,
                _ => *item,
            };
        }
    }
    sum
}
"#;
        let (ranges, source) = extract_fold_ranges("src/lib.rs", src);
        assert_eq!(source, "ast");
        assert!(ranges.iter().any(|r| r.kind == "imports" && r.start_line == 1 && r.end_line == 3));
        assert!(ranges.iter().any(|r| r.kind == "function" && r.start_line == 5 && r.end_line == 16));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 7 && r.end_line == 14));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 8 && r.end_line == 13));
    }

    #[test]
    fn extracts_ts_class_if_for_and_imports() {
        let src = r#"import { a } from "./a";
import { b } from "./b";
import { c } from "./c";

export class Service {
  run(items: number[]) {
    for (const n of items) {
      if (n > 0) {
        console.log(n);
      }
    }
  }
}
"#;
        let (ranges, source) = extract_fold_ranges("src/service.ts", src);
        assert_eq!(source, "ast");
        assert!(ranges.iter().any(|r| r.kind == "imports" && r.start_line == 1 && r.end_line == 3));
        assert!(ranges.iter().any(|r| r.kind == "class" && r.start_line == 5));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 7));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 8));
    }

    #[test]
    fn extracts_kotlin_brace_folds_ignoring_strings() {
        let src = r#"class Worker {
    fun run(xs: List<Int>) {
        val fake = "{"
        for (x in xs) {
            if (x > 0) {
                println(fake)
            }
        }
    }
}
"#;
        let (ranges, source) = extract_fold_ranges("src/Worker.kt", src);
        assert_eq!(source, "heuristic");
        assert!(ranges.iter().any(|r| r.kind == "class" && r.start_line == 1 && r.end_line == 10));
        assert!(ranges.iter().any(|r| r.kind == "function" && r.start_line == 2 && r.end_line == 9));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 4 && r.end_line == 8));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 5 && r.end_line == 7));
    }

    #[test]
    fn extracts_python_indent_folds() {
        let src = r#"class Handler:
    def handle(self, items):
        for item in items:
            if item > 0:
                print(item)
        return True
"#;
        let (ranges, source) = extract_fold_ranges("app/handler.py", src);
        assert_eq!(source, "heuristic");
        assert!(ranges.iter().any(|r| r.kind == "class" && r.start_line == 1 && r.end_line == 6));
        assert!(ranges.iter().any(|r| r.kind == "function" && r.start_line == 2 && r.end_line == 6));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 3 && r.end_line == 5));
        assert!(ranges.iter().any(|r| r.kind == "control" && r.start_line == 4 && r.end_line == 5));
    }
}
