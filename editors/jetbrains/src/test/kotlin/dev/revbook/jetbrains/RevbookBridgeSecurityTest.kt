package dev.revbook.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.nio.file.Files

class RevbookBridgeSecurityTest {
    @Test
    fun resolveSidecarApiUriAllowsOnlySameOriginApiPaths() {
        val base = "http://127.0.0.1:4173"
        assertEquals(
            "http://127.0.0.1:4173/api/r/rv-1/session",
            RevbookServerService.resolveSidecarApiUri(base, "/api/r/rv-1/session").toString()
        )
        assertEquals(
            "http://127.0.0.1:4173/api/recent?q=auth",
            RevbookServerService.resolveSidecarApiUri(base, "/api/recent?q=auth").toString()
        )

        val rejected = listOf(
            "",
            "/health",
            "//evil.example/api/x",
            "https://evil.example/api/x",
            "@evil.example/api/x",
            "/api/a@evil.example/x",
            "/api/..\\evil",
            "/api/test\nheader"
        )
        for (bad in rejected) {
            assertThrows("Expected rejection for '$bad'", IllegalArgumentException::class.java) {
                RevbookServerService.resolveSidecarApiUri(base, bad)
            }
        }
    }

    @Test
    fun resolveRepoPathBlocksSymlinkEscapesAndEnforcesAllowedRoots() {
        val tmp = Files.createTempDirectory("hw-jb-sec-")
        try {
            val repo = Files.createDirectories(tmp.resolve("repo"))
            val src = Files.createDirectories(repo.resolve("src"))
            val outside = Files.createDirectories(tmp.resolve("outside"))
            val secret = Files.writeString(outside.resolve("secret.txt"), "secret")
            Files.createSymbolicLink(src.resolve("escape.txt"), secret)
            Files.writeString(repo.resolve("..foo"), "ok")

            assertNotNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/lib.rs"))
            assertNotNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "..foo"))
            assertNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "../outside/secret.txt"))
            assertNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "/etc/passwd"))
            assertNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/escape.txt"))

            assertNotNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/lib.rs", listOf(tmp)))
            assertNull(RevbookReviewNoteMarkers.resolveRepoPath(outside.toString(), "secret.txt", listOf(repo)))
            assertNull(RevbookReviewNoteMarkers.resolveRepoPath("/etc", "passwd", listOf(repo)))
            assertNull(RevbookReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/lib.rs", emptyList()))
        } finally {
            tmp.toFile().deleteRecursively()
        }
    }

    @Test
    fun normalizeStaticResourcePathBlocksClasspathTraversal() {
        assertEquals("web/index.html", RevbookCockpitPanel.normalizeStaticResourcePath("http://revbook.local/"))
        assertEquals("web/index.html", RevbookCockpitPanel.normalizeStaticResourcePath("http://revbook.local/r/rv-1"))
        assertEquals("web/assets/app.js", RevbookCockpitPanel.normalizeStaticResourcePath("http://revbook.local/assets/app.js"))
        assertNull(RevbookCockpitPanel.normalizeStaticResourcePath("http://revbook.local/../META-INF/plugin.xml"))
        assertNull(RevbookCockpitPanel.normalizeStaticResourcePath("http://revbook.local/%2e%2e/META-INF/plugin.xml"))
        assertNull(RevbookCockpitPanel.normalizeStaticResourcePath("http://revbook.local/assets\\..\\plugin.xml"))
    }

    @Test
    fun parseGitRenameChainFollowsSingleAndMultiHopRenames() {
        val output = """
            R098	crates/mid/src/hydrate.rs	crates/revbook-ast/src/hydrate.rs
            R100	crates/hunkweave-ast/src/hydrate.rs	crates/mid/src/hydrate.rs
            R090	a/b.rs	c/d.rs
        """.trimIndent()
        assertEquals(
            "crates/revbook-ast/src/hydrate.rs",
            RevbookReviewNoteMarkers.parseGitRenameChain(output, "crates/hunkweave-ast/src/hydrate.rs")
        )
        assertEquals("c/d.rs", RevbookReviewNoteMarkers.parseGitRenameChain(output, "a/b.rs"))
        assertNull(RevbookReviewNoteMarkers.parseGitRenameChain(output, "missing.rs"))

        val cyclic = "R100\tb.rs\ta.rs\nR100\ta.rs\tb.rs\n"
        RevbookReviewNoteMarkers.parseGitRenameChain(cyclic, "a.rs")
    }
}
