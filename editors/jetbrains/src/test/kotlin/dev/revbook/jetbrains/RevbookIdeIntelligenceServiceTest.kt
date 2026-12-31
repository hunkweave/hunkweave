package dev.revbook.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RevbookIdeIntelligenceServiceTest {
    @Test
    fun sanitizeDocHtmlRemovesScriptsEventsAndRewritesPsiLinks() {
        val raw = """
            <div>
              <script>alert('xss')</script>
              <a href="psi_element://com.example.Foo" onclick="evil()">Foo</a>
              <a href="javascript:alert(1)">bad</a>
              <p>Helpful docs</p>
            </div>
        """.trimIndent()
        val sanitized = RevbookIdeIntelligenceService.sanitizeDocHtml(raw)
        assertFalse(sanitized.contains("<script"))
        assertFalse(sanitized.contains("onclick"))
        assertFalse(sanitized.contains("javascript:"))
        assertTrue(sanitized.contains("data-psi-link=\"com.example.Foo\""))
        assertTrue(sanitized.contains(">Foo</a>"))
        assertTrue(sanitized.contains("Helpful docs"))

        val bypassAttempt = """
            <img/onerror="alert(1)" src=x>
            <svg onload="alert(2)"><circle/></svg>
            <iframe src="https://evil.example"></iframe>
            <base href="https://evil.example/">
            <a href="&#106;avascript:alert(3)">enc</a>
            <script>unclosed()
        """.trimIndent()
        val cleaned = RevbookIdeIntelligenceService.sanitizeDocHtml(bypassAttempt)
        assertFalse(cleaned.contains("<img"))
        assertFalse(cleaned.contains("onerror"))
        assertFalse(cleaned.contains("<svg"))
        assertFalse(cleaned.contains("<iframe"))
        assertFalse(cleaned.contains("<base"))
        assertFalse(cleaned.contains("javascript:"))
        assertFalse(cleaned.contains("unclosed"))
    }

    @Test
    fun stripHtmlToPlainDecodesEntitiesAndCollapsesWhitespace() {
        val plain = RevbookIdeIntelligenceService.stripHtmlToPlain(
            "<b>fun</b>&nbsp;parse(x:&nbsp;List&lt;String&gt;)\n  : Map&lt;String, Int&gt;"
        )
        assertEquals("fun parse(x: List<String>) : Map<String, Int>", plain)
    }

    @Test
    fun classifyFoldKindMapsControlFunctionClassAndImports() {
        assertEquals("imports", RevbookIdeIntelligenceService.classifyFoldKind("KtImportList", "import a.b.C"))
        assertEquals("control", RevbookIdeIntelligenceService.classifyFoldKind("KtBlockExpression", "if (ready) {"))
        assertEquals("control", RevbookIdeIntelligenceService.classifyFoldKind("PsiBlockStatement", "for (item in items) {"))
        assertEquals("function", RevbookIdeIntelligenceService.classifyFoldKind("KtNamedFunction", "fun run() {"))
        assertEquals("class", RevbookIdeIntelligenceService.classifyFoldKind("KtClass", "class Runner {"))
        assertEquals("comment", RevbookIdeIntelligenceService.classifyFoldKind("PsiCommentImpl", "/* doc */"))
    }

    @Test
    fun dedupAndSortFoldsPrefersSemanticKindAndWiderSpan() {
        val deduped = RevbookIdeIntelligenceService.dedupAndSortFolds(
            listOf(
                RevbookIdeIntelligenceService.FoldCandidate(10, 10, "block", "single"),
                RevbookIdeIntelligenceService.FoldCandidate(5, 12, "block", "outer block"),
                RevbookIdeIntelligenceService.FoldCandidate(5, 8, "function", "fun foo()"),
                RevbookIdeIntelligenceService.FoldCandidate(1, 3, "block", "small"),
                RevbookIdeIntelligenceService.FoldCandidate(1, 6, "block", "wider")
            )
        )
        assertEquals(2, deduped.size)
        assertEquals(1, deduped[0].startLine)
        assertEquals(6, deduped[0].endLine)
        assertEquals(5, deduped[1].startLine)
        assertEquals(12, deduped[1].endLine)
        assertEquals("function", deduped[1].kind)
    }

    @Test
    fun classifiesDeclarationPsiElementsAndSkipsAttributes() {
        assertTrue(RevbookIdeIntelligenceService.isDeclarationPsiClass("RsStructItemImpl"))
        assertTrue(RevbookIdeIntelligenceService.isDeclarationPsiClass("RsFunctionImpl"))
        assertTrue(RevbookIdeIntelligenceService.isDeclarationPsiClass("KtClass"))
        assertFalse(RevbookIdeIntelligenceService.isDeclarationPsiClass("RsOuterAttrImpl"))
        assertFalse(RevbookIdeIntelligenceService.isDeclarationPsiClass("RsMetaItemImpl"))
        assertFalse(RevbookIdeIntelligenceService.isDeclarationPsiClass("RsNamedFieldDeclImpl"))
        assertFalse(RevbookIdeIntelligenceService.isDeclarationPsiClass("PsiCommentImpl"))
        assertFalse(RevbookIdeIntelligenceService.isDeclarationPsiClass("RsFile"))
    }

    @Test
    fun expandDeclarationEndLineHandlesRustMacroAttributesStringsAndUnitStructs() {
        val rustLines = listOf(
            "#[epmacros::m_build_db (",
            "    table = \"work_team\",",
            "    meta = { \"inner\": \"}\" }",
            ")]",
            "/// Represents a work team.",
            "pub struct WorkTeam<'a> {",
            "    pub id: i64,",
            "    pub note: &'a str, // } ignored",
            "    pub brace: &'static str, // \"{\"",
            "    pub active: bool,",
            "}",
            "pub fn unrelated() {}"
        )
        assertEquals(11, RevbookIdeIntelligenceService.expandDeclarationEndLine(rustLines, 1, 4))

        val unitStruct = listOf("#[derive(Debug)]", "pub struct Marker;", "fn after() {}")
        assertEquals(2, RevbookIdeIntelligenceService.expandDeclarationEndLine(unitStruct, 1, 1))
    }

    @Test
    fun mergeDiagnosticsDeduplicatesMarkupErrorsOverSyntaxErrors() {
        val markup = listOf(
            RevbookIdeIntelligenceService.DiagnosticItem(10, 5, 10, "error", "expected `;`", "annotator"),
            RevbookIdeIntelligenceService.DiagnosticItem(20, 1, 4, "warning", "unused import", "inspection")
        )
        val syntax = listOf(
            RevbookIdeIntelligenceService.DiagnosticItem(10, 5, 6, "error", "expected `;`", "syntax"),
            RevbookIdeIntelligenceService.DiagnosticItem(4, 2, 6, "error", "unexpected token", "syntax")
        )
        val merged = RevbookIdeIntelligenceService.mergeDiagnostics(markup, syntax)
        assertEquals(3, merged.size)
        assertEquals(4, merged[0].line)
        assertEquals("syntax", merged[0].source)
        assertEquals(10, merged[1].line)
        assertEquals("annotator", merged[1].source)
        assertEquals(20, merged[2].line)
    }
}
