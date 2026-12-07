use tree_sitter::{Language, Node, Parser};

use crate::{
    ExtractedImport, ExtractedSymbol, ImportKind, ParsedFile, field_text, node_line_span, node_text,
};

/// Dialect for JS/TS family AST parsing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum JsTsDialect {
    TypeScript,
    Tsx,
    JavaScript,
}

/// Parses a TypeScript, TSX, or JavaScript file with `tree-sitter`, extracting symbols and module imports.
pub(crate) fn parse_ts_js_file(source: &str, dialect: JsTsDialect) -> ParsedFile {
    let language: Language = match dialect {
        JsTsDialect::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        JsTsDialect::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
        JsTsDialect::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
    };

    let mut parser = Parser::new();
    if parser.set_language(&language).is_err() {
        return ParsedFile::default();
    }
    let Some(tree) = parser.parse(source, None) else {
        return ParsedFile::default();
    };

    let mut out = ParsedFile::default();
    let root = tree.root_node();
    collect_top_level_items(root, source.as_bytes(), &mut out);
    collect_dynamic_imports(root, source.as_bytes(), &mut out);
    out
}

fn collect_top_level_items(node: Node<'_>, src: &[u8], out: &mut ParsedFile) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "import_statement" => {
                if let Some(spec) = extract_source_string(child, src) {
                    out.imports.push(ExtractedImport {
                        spec,
                        kind: ImportKind::TsJsModule,
                    });
                }
            }
            "export_statement" => {
                if let Some(spec) = extract_source_string(child, src) {
                    out.imports.push(ExtractedImport {
                        spec,
                        kind: ImportKind::TsJsModule,
                    });
                }
                let span = node_line_span(child);
                if let Some(decl) = child.child_by_field_name("declaration") {
                    collect_declaration_symbols(decl, src, Some(span), out);
                } else if let Some(val) = child.child_by_field_name("value") {
                    collect_declaration_symbols(val, src, Some(span), out);
                } else {
                    let mut inner_cursor = child.walk();
                    for inner in child.named_children(&mut inner_cursor) {
                        collect_declaration_symbols(inner, src, Some(span), out);
                    }
                }
            }
            _ => {
                collect_declaration_symbols(child, src, None, out);
            }
        }
    }
}

fn collect_declaration_symbols(
    node: Node<'_>,
    src: &[u8],
    override_span: Option<(usize, usize)>,
    out: &mut ParsedFile,
) {
    let (start_line, end_line) = override_span.unwrap_or_else(|| node_line_span(node));
    match node.kind() {
        "function_declaration" | "generator_function_declaration" => {
            if let Some(name) = field_text(node, "name", src) {
                out.symbols.push(ExtractedSymbol {
                    label: format!("function {name}"),
                    start_line,
                    end_line,
                });
            }
        }
        "class_declaration" => {
            if let Some(name) = field_text(node, "name", src) {
                out.symbols.push(ExtractedSymbol {
                    label: format!("class {name}"),
                    start_line,
                    end_line,
                });
            }
            if let Some(body) = node.child_by_field_name("body") {
                collect_class_methods(body, src, out);
            }
        }
        "interface_declaration" => {
            if let Some(name) = field_text(node, "name", src) {
                out.symbols.push(ExtractedSymbol {
                    label: format!("interface {name}"),
                    start_line,
                    end_line,
                });
            }
        }
        "type_alias_declaration" => {
            if let Some(name) = field_text(node, "name", src) {
                out.symbols.push(ExtractedSymbol {
                    label: format!("type {name}"),
                    start_line,
                    end_line,
                });
            }
        }
        "enum_declaration" => {
            if let Some(name) = field_text(node, "name", src) {
                out.symbols.push(ExtractedSymbol {
                    label: format!("enum {name}"),
                    start_line,
                    end_line,
                });
            }
        }
        "lexical_declaration" | "variable_declaration" => {
            let keyword = node
                .child(0)
                .and_then(|c| node_text(c, src))
                .filter(|k| matches!(*k, "const" | "let" | "var"))
                .unwrap_or("const");
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                if child.kind() == "variable_declarator"
                    && let Some(name) = field_text(child, "name", src)
                {
                    out.symbols.push(ExtractedSymbol {
                        label: format!("{keyword} {name}"),
                        start_line,
                        end_line,
                    });
                }
            }
        }
        _ => {}
    }
}

fn collect_class_methods(body: Node<'_>, src: &[u8], out: &mut ParsedFile) {
    let mut cursor = body.walk();
    for member in body.named_children(&mut cursor) {
        if member.kind() == "method_definition"
            && let Some(name) = field_text(member, "name", src)
        {
            let (start_line, end_line) = node_line_span(member);
            out.symbols.push(ExtractedSymbol {
                label: format!("method {name}"),
                start_line,
                end_line,
            });
        }
    }
}

fn collect_dynamic_imports(node: Node<'_>, src: &[u8], out: &mut ParsedFile) {
    if node.kind() == "call_expression"
        && let Some(callee) = node.child_by_field_name("function")
        && let Some(callee_name) = node_text(callee, src)
        && matches!(callee_name, "import" | "require")
        && let Some(args) = node.child_by_field_name("arguments")
    {
        let mut arg_cursor = args.walk();
        if let Some(first_arg) = args.named_children(&mut arg_cursor).next()
            && first_arg.kind() == "string"
            && let Some(spec) = strip_string_quotes(first_arg, src)
        {
            out.imports.push(ExtractedImport {
                spec,
                kind: ImportKind::TsJsModule,
            });
        }
    }

    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        collect_dynamic_imports(child, src, out);
    }
}

fn extract_source_string(node: Node<'_>, src: &[u8]) -> Option<String> {
    let source_node = node.child_by_field_name("source")?;
    strip_string_quotes(source_node, src)
}

fn strip_string_quotes(node: Node<'_>, src: &[u8]) -> Option<String> {
    let raw = node_text(node, src)?;
    let trimmed = raw
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .or_else(|| raw.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
        .or_else(|| raw.strip_prefix('`').and_then(|s| s.strip_suffix('`')))
        .unwrap_or(raw)
        .trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}
