package dev.revbook.jetbrains

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files
import java.util.Properties

class RevbookBinaryResolverTest {
    @Test
    fun `maps OS and arch to release target triples`() {
        assertEquals("x86_64-unknown-linux-musl", RevbookBinaryResolver.resolveTargetTriple("Linux", "amd64"))
        assertEquals("aarch64-unknown-linux-musl", RevbookBinaryResolver.resolveTargetTriple("Linux", "aarch64"))
        assertEquals("aarch64-apple-darwin", RevbookBinaryResolver.resolveTargetTriple("Mac OS X", "aarch64"))
        assertEquals("x86_64-apple-darwin", RevbookBinaryResolver.resolveTargetTriple("Mac OS X", "x86_64"))
        assertEquals("x86_64-pc-windows-msvc", RevbookBinaryResolver.resolveTargetTriple("Windows 11", "amd64"))
    }

    @Test
    fun `parses valid sha256 digest lines`() {
        val digest = "A3F1B2C4D5E6F708192A3B4C5D6E7F8091A2B3C4D5E6F708192A3B4C5D6E7F80  revbook.tar.gz\n"
        assertEquals(
            "a3f1b2c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f80",
            RevbookBinaryResolver.parseSha256(digest)
        )
    }

    @Test
    fun `prefers stable release when present and falls back to prerelease`() {
        val releases = listOf(
            GitHubReleaseInfo("v0.2.0-draft", draft = true, prerelease = false),
            GitHubReleaseInfo("v0.2.0-alpha.1", draft = false, prerelease = true),
            GitHubReleaseInfo("v0.1.0", draft = false, prerelease = false)
        )
        assertEquals("v0.1.0", RevbookBinaryResolver.selectReleaseTag(releases))

        val onlyAlpha = listOf(GitHubReleaseInfo("v0.1.0-alpha.2", draft = false, prerelease = true))
        assertEquals("v0.1.0-alpha.2", RevbookBinaryResolver.selectReleaseTag(onlyAlpha))

        assertEquals(
            "v0.2.0-alpha.1",
            RevbookBinaryResolver.selectReleaseTag(releases, expectedVersion = "0.2.0-alpha.1")
        )
    }

    @Test
    fun `compares server semver cleanly across alpha and stable`() {
        assertTrue(RevbookBinaryResolver.isServerOlderThan("0.1.0-alpha.4", "0.1.0-alpha.6"))
        assertTrue(RevbookBinaryResolver.isServerOlderThan("0.1.0-alpha.6", "0.1.0"))
        assertTrue(!RevbookBinaryResolver.isServerOlderThan("0.1.0", "0.1.0"))
        assertTrue(!RevbookBinaryResolver.isServerOlderThan("0.1.0+abc123", "0.1.0"))
        assertTrue(RevbookBinaryResolver.isServerOlderThan("0.2.0-beta", "0.2.0"))
        assertTrue(!RevbookBinaryResolver.isServerOlderThan("0.1.1", "0.1.0"))
        assertTrue(!RevbookBinaryResolver.isServerOlderThan("0.1.0", "0.1.0-alpha.6"))
    }

    @Test
    fun `isolates cached binaries by expected plugin version`() {
        val tmpDir = Files.createTempDirectory("hw-jb-ver-")
        try {
            val legacyBin = tmpDir.resolve("x86_64-unknown-linux-musl").resolve("revbook")
            Files.createDirectories(legacyBin.parent)
            Files.writeString(legacyBin, "old")

            assertNull(
                RevbookBinaryResolver.resolveBinary(
                    configuredPath = "",
                    cacheDir = tmpDir,
                    pathEnv = "",
                    osName = "Linux",
                    osArch = "amd64",
                    expectedVersion = "0.1.0-alpha.6"
                )
            )

            val versionedBin = tmpDir.resolve("0.1.0-alpha.6").resolve("x86_64-unknown-linux-musl").resolve("revbook")
            Files.createDirectories(versionedBin.parent)
            Files.writeString(versionedBin, "new")
            versionedBin.toFile().setExecutable(true)

            val hit = RevbookBinaryResolver.resolveBinary(
                configuredPath = "",
                cacheDir = tmpDir,
                pathEnv = "",
                osName = "Linux",
                osArch = "amd64",
                expectedVersion = "0.1.0-alpha.6"
            )
            assertEquals(ResolvedBinary(versionedBin.toString(), BinarySource.CACHED), hit)
        } finally {
            tmpDir.toFile().deleteRecursively()
        }
    }

    @Test
    fun `findOnPath strips quotes from PATH entries without throwing`() {
        val tmpDir = Files.createTempDirectory("hw-jb-path-")
        try {
            val exe = tmpDir.resolve("revbook")
            Files.writeString(exe, "#!/bin/sh\n")
            exe.toFile().setExecutable(true)
            val quotedPath = "\"${tmpDir}\""
            val found = RevbookBinaryResolver.findOnPath("revbook", quotedPath)
            assertEquals(exe, found)
        } finally {
            tmpDir.toFile().deleteRecursively()
        }
    }

    @Test
    fun `resolves custom path and cached binary`() {
        val tmpDir = Files.createTempDirectory("hw-jb-test-")
        try {
            val targetDir = tmpDir.resolve("x86_64-unknown-linux-musl")
            Files.createDirectories(targetDir)
            val cachedBin = targetDir.resolve("revbook")
            Files.writeString(cachedBin, "stub")
            cachedBin.toFile().setExecutable(true)

            val resolvedCached = RevbookBinaryResolver.resolveBinary(
                configuredPath = "",
                cacheDir = tmpDir,
                pathEnv = "",
                osName = "Linux",
                osArch = "amd64"
            )
            assertEquals(ResolvedBinary(cachedBin.toString(), BinarySource.CACHED), resolvedCached)

            val customBin = tmpDir.resolve("custom-hw")
            Files.writeString(customBin, "stub")
            customBin.toFile().setExecutable(true)
            val resolvedCustom = RevbookBinaryResolver.resolveBinary(
                configuredPath = customBin.toString(),
                cacheDir = tmpDir,
                pathEnv = "",
                osName = "Linux",
                osArch = "amd64"
            )
            assertEquals(ResolvedBinary(customBin.toString(), BinarySource.CUSTOM), resolvedCustom)

            val missing = RevbookBinaryResolver.resolveBinary(
                configuredPath = "",
                cacheDir = tmpDir.resolve("empty"),
                pathEnv = "",
                osName = "Linux",
                osArch = "amd64"
            )
            assertNull(missing)
            assertTrue(Files.exists(cachedBin))
        } finally {
            tmpDir.toFile().deleteRecursively()
        }
    }

    @Test
    fun `exposes generated plugin version metadata on classpath`() {
        val stream = RevbookServerService::class.java.classLoader
            .getResourceAsStream("revbook-plugin.properties")
        assertNotNull("Expected generated revbook-plugin.properties on classpath", stream)
        val version = stream!!.use { s ->
            Properties().apply { load(s) }.getProperty("version")?.trim()
        }
        assertNotNull("Expected non-null version in revbook-plugin.properties", version)
        assertTrue(
            "Expected semantic version, got '$version'",
            Regex("^\\d+\\.\\d+\\.\\d+.*").matches(version!!)
        )
    }
}
