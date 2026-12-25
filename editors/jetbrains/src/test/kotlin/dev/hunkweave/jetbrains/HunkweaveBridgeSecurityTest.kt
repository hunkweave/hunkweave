package dev.hunkweave.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.nio.file.Files

class HunkweaveBridgeSecurityTest {
    @Test
    fun resolveSidecarApiUriAllowsOnlySameOriginApiPaths() {
        val base = "http://127.0.0.1:4173"
        assertEquals(
            "http://127.0.0.1:4173/api/r/rv-1/session",
            HunkweaveServerService.resolveSidecarApiUri(base, "/api/r/rv-1/session").toString()
        )
        assertEquals(
            "http://127.0.0.1:4173/api/recent?q=auth",
            HunkweaveServerService.resolveSidecarApiUri(base, "/api/recent?q=auth").toString()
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
                HunkweaveServerService.resolveSidecarApiUri(base, bad)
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

            assertNotNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/lib.rs"))
            assertNotNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "..foo"))
            assertNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "../outside/secret.txt"))
            assertNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "/etc/passwd"))
            assertNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/escape.txt"))

            assertNotNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/lib.rs", listOf(tmp)))
            assertNull(HunkweaveReviewNoteMarkers.resolveRepoPath(outside.toString(), "secret.txt", listOf(repo)))
            assertNull(HunkweaveReviewNoteMarkers.resolveRepoPath("/etc", "passwd", listOf(repo)))
            assertNull(HunkweaveReviewNoteMarkers.resolveRepoPath(repo.toString(), "src/lib.rs", emptyList()))
        } finally {
            tmp.toFile().deleteRecursively()
        }
    }

    @Test
    fun normalizeStaticResourcePathBlocksClasspathTraversal() {
        assertEquals("web/index.html", HunkweaveCockpitPanel.normalizeStaticResourcePath("http://hunkweave.local/"))
        assertEquals("web/index.html", HunkweaveCockpitPanel.normalizeStaticResourcePath("http://hunkweave.local/r/rv-1"))
        assertEquals("web/assets/app.js", HunkweaveCockpitPanel.normalizeStaticResourcePath("http://hunkweave.local/assets/app.js"))
        assertNull(HunkweaveCockpitPanel.normalizeStaticResourcePath("http://hunkweave.local/../META-INF/plugin.xml"))
        assertNull(HunkweaveCockpitPanel.normalizeStaticResourcePath("http://hunkweave.local/%2e%2e/META-INF/plugin.xml"))
        assertNull(HunkweaveCockpitPanel.normalizeStaticResourcePath("http://hunkweave.local/assets\\..\\plugin.xml"))
    }
}
