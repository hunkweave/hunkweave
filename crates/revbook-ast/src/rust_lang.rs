use tree_sitter::{Node, Parser};

use crate::{
    ExtractedImport, ExtractedSymbol, ImportKind, ParsedFile, field_text, node_line_span, node_text,
};

/// Parses a Rust source file with `tree-sitter-rust`, extracting symbol spans and `use`/`mod` imports.
pub(crate) fn parse_rust_file(source: &str) -> ParsedFile {
    let mut parser = Parser::new();
    let language = tree_sitter_rust::LANGUAGE.into();
    if parser.set_language(&language).is_err() {
        return ParsedFile::default();
    }
    let Some(tree) = parser.parse(source, None) else {
        return ParsedFile::default();
    };

    let mut out = ParsedFile::default();
    collect_rust_items(tree.root_node(), source.as_bytes(), &mut out);
    out
}

fn collect_rust_items(node: Node<'_>, src: &[u8], out: &mut ParsedFile) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "function_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("fn {name}"), child);
                }
            }
            "struct_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("struct {name}"), child);
                }
            }
            "enum_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("enum {name}"), child);
                }
            }
            "trait_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("trait {name}"), child);
                }
                if let Some(body) = child.child_by_field_name("body") {
                    collect_rust_items(body, src, out);
                }
            }
            "impl_item" => {
                if let Some(ty) = field_text(child, "type", src) {
                    let label = match field_text(child, "trait", src) {
                        Some(tr) => format!("impl {tr} for {ty}"),
                        None => format!("impl {ty}"),
                    };
                    push_symbol(out, label, child);
                }
                if let Some(body) = child.child_by_field_name("body") {
                    collect_rust_items(body, src, out);
                }
            }
            "mod_item" => {
                let name = field_text(child, "name", src);
                if let Some(body) = child.child_by_field_name("body") {
                    if let Some(mod_name) = name {
                        push_symbol(out, format!("mod {mod_name}"), child);
                    }
                    collect_rust_items(body, src, out);
                } else if let Some(mod_name) = name {
                    out.imports.push(ExtractedImport {
                        spec: mod_name.to_string(),
                        kind: ImportKind::RustMod,
                    });
                }
            }
            "const_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("const {name}"), child);
                }
            }
            "static_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("static {name}"), child);
                }
            }
            "type_item" => {
                if let Some(name) = field_text(child, "name", src) {
                    push_symbol(out, format!("type {name}"), child);
                }
            }
            "use_declaration" => {
                if let Some(arg) = child.child_by_field_name("argument") {
                    let mut paths = Vec::new();
                    collect_use_paths(arg, src, None, &mut paths);
                    for path in paths {
                        out.imports.push(ExtractedImport {
                            spec: path,
                            kind: ImportKind::RustUse,
                        });
                    }
                }
            }
            _ => {}
        }
    }
}

fn collect_use_paths(node: Node<'_>, src: &[u8], prefix: Option<&str>, out: &mut Vec<String>) {
    match node.kind() {
        "identifier" | "crate" | "super" | "self" => {
            if let Some(text) = node_text(node, src) {
                out.push(join_rust_path(prefix, text));
            }
        }
        "scoped_identifier" => {
            if let Some(full) = flatten_rust_path(node, src) {
                out.push(join_rust_path(prefix, &full));
            }
        }
        "use_as_clause" => {
            if let Some(path) = node.child_by_field_name("path") {
                collect_use_paths(path, src, prefix, out);
            }
        }
        "use_wildcard" => {
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                if let Some(full) = flatten_rust_path(child, src) {
                    out.push(join_rust_path(prefix, &full));
                }
            }
        }
        "scoped_use_list" => {
            let sub_prefix = node
                .child_by_field_name("path")
                .and_then(|p| flatten_rust_path(p, src))
                .map(|p| join_rust_path(prefix, &p))
                .or_else(|| prefix.map(str::to_string));

            if let Some(list) = node.child_by_field_name("list") {
                collect_use_paths(list, src, sub_prefix.as_deref(), out);
            }
        }
        "use_list" => {
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                collect_use_paths(child, src, prefix, out);
            }
        }
        _ => {}
    }
}

fn flatten_rust_path(node: Node<'_>, src: &[u8]) -> Option<String> {
    match node.kind() {
        "identifier" | "crate" | "super" | "self" => node_text(node, src).map(str::to_string),
        "scoped_identifier" => {
            let path = node
                .child_by_field_name("path")
                .and_then(|p| flatten_rust_path(p, src));
            let name = node
                .child_by_field_name("name")
                .and_then(|n| node_text(n, src));
            match (path, name) {
                (Some(p), Some(n)) => Some(format!("{p}::{n}")),
                (None, Some(n)) => Some(n.to_string()),
                (Some(p), None) => Some(p),
                (None, None) => None,
            }
        }
        _ => node_text(node, src).map(str::to_string),
    }
}

fn join_rust_path(prefix: Option<&str>, segment: &str) -> String {
    match prefix {
        Some(p) if !p.is_empty() => format!("{p}::{segment}"),
        _ => segment.to_string(),
    }
}

fn push_symbol(out: &mut ParsedFile, label: String, node: Node<'_>) {
    let (start_line, end_line) = node_line_span(node);
    out.symbols.push(ExtractedSymbol {
        label,
        start_line,
        end_line,
    });
}
