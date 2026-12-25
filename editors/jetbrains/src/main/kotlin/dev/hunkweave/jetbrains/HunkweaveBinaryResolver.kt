package dev.hunkweave.jetbrains

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import java.io.File
import java.io.InputStream
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption
import java.nio.file.attribute.PosixFilePermission
import java.security.MessageDigest
import java.time.Duration
import java.util.zip.GZIPInputStream
import java.util.zip.ZipInputStream

enum class BinarySource {
    CUSTOM,
    CACHED,
    PATH
}

data class ResolvedBinary(
    val command: String,
    val source: BinarySource
)

data class GitHubReleaseInfo(
    val tag_name: String = "",
    val draft: Boolean = false,
    val prerelease: Boolean = false
)

object HunkweaveBinaryResolver {
    private const val REPO = "hunkweave/hunkweave"
    private val gson = Gson()

    fun resolveTargetTriple(
        osName: String = System.getProperty("os.name"),
        osArch: String = System.getProperty("os.arch")
    ): String? {
        val os = osName.lowercase()
        val arch = osArch.lowercase()
        return when {
            os.contains("linux") && (arch == "amd64" || arch == "x86_64") ->
                "x86_64-unknown-linux-musl"
            os.contains("linux") && (arch == "aarch64" || arch == "arm64") ->
                "aarch64-unknown-linux-musl"
            (os.contains("mac") || os.contains("darwin")) && (arch == "aarch64" || arch == "arm64") ->
                "aarch64-apple-darwin"
            (os.contains("mac") || os.contains("darwin")) && (arch == "x86_64" || arch == "amd64") ->
                "x86_64-apple-darwin"
            os.contains("win") && (arch == "amd64" || arch == "x86_64") ->
                "x86_64-pc-windows-msvc"
            else -> null
        }
    }

    fun executableName(osName: String = System.getProperty("os.name")): String =
        if (osName.lowercase().contains("win")) "hunkweave.exe" else "hunkweave"

    fun defaultCacheDir(
        osName: String = System.getProperty("os.name"),
        userHome: String = System.getProperty("user.home"),
        xdgDataHome: String? = System.getenv("XDG_DATA_HOME"),
        localAppData: String? = System.getenv("LOCALAPPDATA")
    ): Path {
        val base = when {
            osName.lowercase().contains("win") && !localAppData.isNullOrBlank() ->
                Path.of(localAppData, "hunkweave")
            !xdgDataHome.isNullOrBlank() ->
                Path.of(xdgDataHome, "hunkweave")
            else ->
                Path.of(userHome, ".local", "share", "hunkweave")
        }
        return base.resolve("ide-bin")
    }

    fun parseSha256(contents: String): String {
        val token = contents.trim().split(Regex("\\s+")).firstOrNull().orEmpty()
        require(token.length == 64 && token.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) {
            "Invalid SHA-256 digest: $token"
        }
        return token.lowercase()
    }

    fun cachedBinaryPath(
        cacheDir: Path = defaultCacheDir(),
        target: String,
        exeName: String,
        expectedVersion: String? = null
    ): Path {
        val versionSegment = expectedVersion?.trim()?.takeIf { it.isNotEmpty() }
        val baseDir = if (versionSegment != null) cacheDir.resolve(versionSegment) else cacheDir
        return baseDir.resolve(target).resolve(exeName)
    }

    fun isServerOlderThan(serverVersion: String, minVersion: String): Boolean {
        val actual = parseSemver(serverVersion) ?: return false
        val expected = parseSemver(minVersion) ?: return false
        if (actual.major != expected.major) return actual.major < expected.major
        if (actual.minor != expected.minor) return actual.minor < expected.minor
        if (actual.patch != expected.patch) return actual.patch < expected.patch
        // Equal core version: a prerelease is older than a stable release.
        if (actual.preNumber == null && expected.preNumber == null) return false
        if (actual.preNumber != null && expected.preNumber == null) return true
        if (actual.preNumber == null && expected.preNumber != null) return false
        return actual.preNumber!! < expected.preNumber!!
    }

    private data class ParsedSemver(
        val major: Int,
        val minor: Int,
        val patch: Int,
        val preNumber: Int?
    )

    private fun parseSemver(raw: String): ParsedSemver? {
        val clean = raw.trim().removePrefix("v").substringBefore('+')
        val match = Regex("""^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$""").find(clean) ?: return null
        val major = match.groupValues[1].toIntOrNull() ?: return null
        val minor = match.groupValues[2].toIntOrNull() ?: return null
        val patch = match.groupValues[3].toIntOrNull() ?: return null
        // Any prerelease sorts before the release; order prereleases by their trailing number.
        val pre = match.groupValues[4].takeIf { it.isNotEmpty() }
            ?.let { Regex("""(\d+)$""").find(it)?.groupValues?.get(1)?.toIntOrNull() ?: 0 }
        return ParsedSemver(major, minor, patch, pre)
    }

    fun resolveBinary(
        configuredPath: String,
        cacheDir: Path = defaultCacheDir(),
        pathEnv: String? = System.getenv("PATH"),
        osName: String = System.getProperty("os.name"),
        osArch: String = System.getProperty("os.arch"),
        expectedVersion: String? = null
    ): ResolvedBinary? {
        val custom = configuredPath.trim()
        if (custom.isNotEmpty()) {
            val file = File(custom)
            require(file.isFile && file.canExecute()) {
                "Configured Hunkweave binary does not exist or is not executable: $custom"
            }
            return ResolvedBinary(custom, BinarySource.CUSTOM)
        }

        val exeName = executableName(osName)
        findOnPath(exeName, pathEnv)?.let { onPath ->
            return ResolvedBinary(onPath.toString(), BinarySource.PATH)
        }

        val target = resolveTargetTriple(osName, osArch)
        if (target != null) {
            val cached = cachedBinaryPath(cacheDir, target, exeName, expectedVersion)
            if (Files.isRegularFile(cached) && Files.isExecutable(cached)) {
                return ResolvedBinary(cached.toString(), BinarySource.CACHED)
            }
        }
        return null
    }

    fun findOnPath(exeName: String, pathEnv: String? = System.getenv("PATH")): Path? {
        if (pathEnv.isNullOrBlank()) return null
        for (dir in pathEnv.split(File.pathSeparatorChar)) {
            val cleaned = dir.trim().trim('"')
            if (cleaned.isBlank()) continue
            val candidate = runCatching { Path.of(cleaned, exeName) }.getOrNull() ?: continue
            if (Files.isRegularFile(candidate) && Files.isExecutable(candidate)) {
                return candidate
            }
        }
        return null
    }

    fun selectReleaseTag(
        releases: List<GitHubReleaseInfo>,
        expectedVersion: String? = null
    ): String? {
        val cleanExpected = expectedVersion?.trim()?.removePrefix("v")?.takeIf { it.isNotEmpty() }
        if (cleanExpected != null) {
            val exact = releases.firstOrNull {
                !it.draft && it.tag_name.trim().removePrefix("v") == cleanExpected
            }
            if (exact != null) return exact.tag_name.trim()
        }
        val stable = releases.firstOrNull { !it.draft && !it.prerelease && it.tag_name.isNotBlank() }
        if (stable != null) return stable.tag_name.trim()
        return releases.firstOrNull { !it.draft && it.tag_name.isNotBlank() }?.tag_name?.trim()
    }

    fun downloadLatestBinary(
        cacheDir: Path = defaultCacheDir(),
        expectedVersion: String? = null
    ): ResolvedBinary {
        val osName = System.getProperty("os.name")
        val target = resolveTargetTriple(osName, System.getProperty("os.arch"))
            ?: error("Unsupported OS/architecture for auto-download; install hunkweave manually on PATH.")
        val exeName = executableName(osName)

        val client = HttpClient.newBuilder()
            .followRedirects(HttpClient.Redirect.NORMAL)
            .connectTimeout(Duration.ofSeconds(15))
            .build()

        val releasesReq = HttpRequest.newBuilder()
            .uri(URI.create("https://api.github.com/repos/$REPO/releases?per_page=20"))
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "hunkweave-jetbrains")
            .timeout(Duration.ofSeconds(20))
            .GET()
            .build()

        val releasesResp = client.send(releasesReq, HttpResponse.BodyHandlers.ofString())
        if (releasesResp.statusCode() !in 200..299) {
            error("Failed to fetch GitHub Releases (HTTP ${releasesResp.statusCode()})")
        }
        val listType = object : TypeToken<List<GitHubReleaseInfo>>() {}.type
        val releases: List<GitHubReleaseInfo> = gson.fromJson(releasesResp.body(), listType)
        val tag = selectReleaseTag(releases, expectedVersion)
            ?: error("No published GitHub Release found for $REPO")

        val isZip = target.contains("windows")
        val ext = if (isZip) "zip" else "tar.gz"
        val asset = "hunkweave-$tag-$target.$ext"
        val baseUrl = "https://github.com/$REPO/releases/download/$tag/$asset"

        val tmpDir = Files.createTempDirectory("hunkweave-jb-dl-")
        try {
            val archivePath = tmpDir.resolve(asset)
            downloadFile(client, baseUrl, archivePath)
            val shaText = downloadText(client, "$baseUrl.sha256")
            val expectedSha = parseSha256(shaText)
            val actualSha = computeSha256(archivePath)
            require(expectedSha == actualSha) {
                "SHA-256 verification failed for $asset: expected $expectedSha, got $actualSha"
            }

            val destExe = cachedBinaryPath(cacheDir, target, exeName, expectedVersion)
            Files.createDirectories(destExe.parent)
            val staging = destExe.parent.resolve(".$exeName.tmp")

            if (isZip) {
                extractFromZip(archivePath, exeName, staging)
            } else {
                extractFromTarGz(archivePath, exeName, staging)
            }

            if (!osName.lowercase().contains("win")) {
                Files.setPosixFilePermissions(
                    staging,
                    setOf(
                        PosixFilePermission.OWNER_READ,
                        PosixFilePermission.OWNER_WRITE,
                        PosixFilePermission.OWNER_EXECUTE,
                        PosixFilePermission.GROUP_READ,
                        PosixFilePermission.GROUP_EXECUTE,
                        PosixFilePermission.OTHERS_READ,
                        PosixFilePermission.OTHERS_EXECUTE
                    )
                )
            }
            Files.move(staging, destExe, StandardCopyOption.REPLACE_EXISTING)
            return ResolvedBinary(destExe.toString(), BinarySource.CACHED)
        } finally {
            tmpDir.toFile().deleteRecursively()
        }
    }

    private fun downloadFile(client: HttpClient, url: String, dest: Path) {
        val req = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .header("User-Agent", "hunkweave-jetbrains")
            .timeout(Duration.ofMinutes(2))
            .GET()
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofFile(dest))
        if (resp.statusCode() !in 200..299) {
            error("Failed to download $url (HTTP ${resp.statusCode()})")
        }
    }

    private fun downloadText(client: HttpClient, url: String): String {
        val req = HttpRequest.newBuilder()
            .uri(URI.create(url))
            .header("User-Agent", "hunkweave-jetbrains")
            .timeout(Duration.ofSeconds(20))
            .GET()
            .build()
        val resp = client.send(req, HttpResponse.BodyHandlers.ofString())
        if (resp.statusCode() !in 200..299) {
            error("Failed to download $url (HTTP ${resp.statusCode()})")
        }
        return resp.body()
    }

    private fun computeSha256(path: Path): String {
        val digest = MessageDigest.getInstance("SHA-256")
        Files.newInputStream(path).use { input ->
            val buf = ByteArray(8192)
            while (true) {
                val read = input.read(buf)
                if (read <= 0) break
                digest.update(buf, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun extractFromZip(archive: Path, exeName: String, outFile: Path) {
        ZipInputStream(Files.newInputStream(archive)).use { zis ->
            while (true) {
                val entry = zis.nextEntry ?: break
                if (!entry.isDirectory && entry.name.endsWith("/$exeName")) {
                    Files.copy(zis, outFile, StandardCopyOption.REPLACE_EXISTING)
                    return
                }
            }
        }
        error("Expected $exeName inside ${archive.fileName}")
    }

    private fun extractFromTarGz(archive: Path, exeName: String, outFile: Path) {
        GZIPInputStream(Files.newInputStream(archive)).use { gz ->
            val header = ByteArray(512)
            while (true) {
                if (!readFully(gz, header)) break
                if (header.all { it == 0.toByte() }) break
                val name = extractTarString(header, 0, 100)
                val sizeStr = extractTarString(header, 124, 12)
                val size = sizeStr.trim().toLongOrNull(8) ?: 0L
                val typeFlag = header[156].toInt().toChar()

                if ((typeFlag == '0' || typeFlag == '\u0000') && name.endsWith("/$exeName")) {
                    Files.newOutputStream(outFile).use { out ->
                        copyExact(gz, out, size)
                    }
                    return
                } else {
                    skipExact(gz, size)
                }

                val pad = ((512 - (size % 512)) % 512).toInt()
                if (pad > 0) skipExact(gz, pad.toLong())
            }
        }
        error("Expected $exeName inside ${archive.fileName}")
    }

    private fun extractTarString(buf: ByteArray, offset: Int, len: Int): String {
        var end = offset
        val limit = offset + len
        while (end < limit && buf[end] != 0.toByte()) end++
        return String(buf, offset, end - offset, Charsets.US_ASCII)
    }

    private fun readFully(input: InputStream, buf: ByteArray): Boolean {
        var off = 0
        while (off < buf.size) {
            val n = input.read(buf, off, buf.size - off)
            if (n < 0) return false
            off += n
        }
        return true
    }

    private fun copyExact(input: InputStream, out: java.io.OutputStream, total: Long) {
        var rem = total
        val buf = ByteArray(8192)
        while (rem > 0) {
            val n = input.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
            if (n < 0) error("Unexpected EOF in tar archive")
            out.write(buf, 0, n)
            rem -= n
        }
    }

    private fun skipExact(input: InputStream, total: Long) {
        var rem = total
        val buf = ByteArray(8192)
        while (rem > 0) {
            val n = input.read(buf, 0, minOf(buf.size.toLong(), rem).toInt())
            if (n < 0) error("Unexpected EOF in tar archive")
            rem -= n
        }
    }
}
