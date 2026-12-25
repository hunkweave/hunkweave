package dev.hunkweave.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HunkweaveIdeIntelligenceServiceTest {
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
        val sanitized = HunkweaveIdeIntelligenceService.sanitizeDocHtml(raw)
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
        val cleaned = HunkweaveIdeIntelligenceService.sanitizeDocHtml(bypassAttempt)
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
        val plain = HunkweaveIdeIntelligenceService.stripHtmlToPlain(
            "<b>fun</b>&nbsp;parse(x:&nbsp;List&lt;String&gt;)\n  : Map&lt;String, Int&gt;"
        )
        assertEquals("fun parse(x: List<String>) : Map<String, Int>", plain)
    }

    @Test
    fun classifyFoldKindMapsControlFunctionClassAndImports() {
        assertEquals("imports", HunkweaveIdeIntelligenceService.classifyFoldKind("KtImportList", "import a.b.C"))
        assertEquals("control", HunkweaveIdeIntelligenceService.classifyFoldKind("KtBlockExpression", "if (ready) {"))
        assertEquals("control", HunkweaveIdeIntelligenceService.classifyFoldKind("PsiBlockStatement", "for (item in items) {"))
        assertEquals("function", HunkweaveIdeIntelligenceService.classifyFoldKind("KtNamedFunction", "fun run() {"))
        assertEquals("class", HunkweaveIdeIntelligenceService.classifyFoldKind("KtClass", "class Runner {"))
        assertEquals("comment", HunkweaveIdeIntelligenceService.classifyFoldKind("PsiCommentImpl", "/* doc */"))
    }

    @Test
    fun dedupAndSortFoldsPrefersSemanticKindAndWiderSpan() {
        val deduped = HunkweaveIdeIntelligenceService.dedupAndSortFolds(
            listOf(
                HunkweaveIdeIntelligenceService.FoldCandidate(10, 10, "block", "single"),
                HunkweaveIdeIntelligenceService.FoldCandidate(5, 12, "block", "outer block"),
                HunkweaveIdeIntelligenceService.FoldCandidate(5, 8, "function", "fun foo()"),
                HunkweaveIdeIntelligenceService.FoldCandidate(1, 3, "block", "small"),
                HunkweaveIdeIntelligenceService.FoldCandidate(1, 6, "block", "wider")
            )
        )
        assertEquals(2, deduped.size)
        assertEquals(1, deduped[0].startLine)
        assertEquals(6, deduped[0].endLine)
        assertEquals(5, deduped[1].startLine)
        assertEquals(12, deduped[1].endLine)
        assertEquals("function", deduped[1].kind)
    }
}
