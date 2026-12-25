package dev.hunkweave.jetbrains

import com.google.gson.Gson
import com.google.gson.JsonParser
import com.intellij.notification.Notification
import com.intellij.notification.NotificationType
import com.intellij.notification.Notifications
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.Service
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.vcs.ProjectLevelVcsManager
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import java.time.Duration
import java.util.Properties
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class CliUpgradeResult(
    val current_version: String = "",
    val latest_version: String = "",
    val target_tag: String = "",
    val update_available: Boolean = false,
    val upgraded: Boolean = false,
    val binary_path: String = "",
    val asset_name: String = "",
    val message: String = ""
)

data class HeadlessHandshake(
    val api_version: Int = 1,
    val server_version: String = "",
    val port: Int = 0,
    val base_url: String = "",
    val token: String = "",
    val pid: Long = 0
)

sealed interface ServerStatus {
    data class Stopped(val error: String? = null) : ServerStatus
    data object Starting : ServerStatus
    data class Running(val handshake: HeadlessHandshake, val source: BinarySource) : ServerStatus
}

data class ApiProxyResult(
    val ok: Boolean,
    val status: Int,
    val bodyText: String
)

@Service(Service.Level.PROJECT)
class HunkweaveServerService(private val project: Project) : Disposable {
    private val log = Logger.getInstance(HunkweaveServerService::class.java)
    private val gson = Gson()
    private val httpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .build()

    private val lock = Any()
    private var process: Process? = null
    private var inFlightStart: CompletableFuture<HeadlessHandshake>? = null
    @Volatile
    private var manuallyStopped = false

    @Volatile
    private var disposed = false

    private class StreamWatch(val cancelled: AtomicBoolean, val closer: java.io.Closeable)

    private val activeStreams = ConcurrentHashMap.newKeySet<StreamWatch>()

    /** Closes cancelled SSE bodies so a blocked `readLine()` is released promptly. */
    private val streamWatchdog: java.util.concurrent.ScheduledExecutorService by lazy {
        java.util.concurrent.Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "hunkweave-sse-watchdog").apply { isDaemon = true }
        }.also { exec ->
            exec.scheduleWithFixedDelay({
                activeStreams.removeIf { w ->
                    if (w.cancelled.get()) {
                        runCatching { w.closer.close() }
                        true
                    } else {
                        false
                    }
                }
            }, 250, 250, TimeUnit.MILLISECONDS)
        }
    }

    @Volatile
    var status: ServerStatus = ServerStatus.Stopped()
        private set

    @Volatile
    var activeProgress: Triple<Int, Int, String>? = null
        private set

    @Volatile
    private var warnedVersionDrift = false

    private val statusListeners = CopyOnWriteArrayList<(ServerStatus) -> Unit>()
    private val progressListeners = CopyOnWriteArrayList<(Triple<Int, Int, String>?) -> Unit>()
    private val reviewRefreshListeners = CopyOnWriteArrayList<() -> Unit>()
    private val logListeners = CopyOnWriteArrayList<(String) -> Unit>()
    private val logLock = Any()
    private val logLines = ArrayDeque<String>()
    private val knownRepoRoots = ConcurrentHashMap.newKeySet<Path>()

    /** Repository roots to review for this project: every VCS root (multi-root aware), else the project base path. */
    fun reviewRoots(): List<String> {
        val vcs = runCatching {
            ProjectLevelVcsManager.getInstance(project).allVcsRoots.map { it.path.path }
        }.getOrDefault(emptyList()).filter { it.isNotBlank() }.distinct()
        if (vcs.isNotEmpty()) return vcs
        return listOfNotNull(project.basePath?.takeIf { it.isNotBlank() })
    }

    /** Returns open project/VCS roots plus repo roots observed from trusted sidecar responses. */
    fun allowedRepoRoots(): Set<Path> {
        val roots = linkedSetOf<Path>()
        project.basePath?.takeIf { it.isNotBlank() }?.let { pathStr ->
            runCatching { roots.add(Path.of(pathStr).toAbsolutePath().normalize()) }
        }
        runCatching {
            ProjectLevelVcsManager.getInstance(project).allVcsRoots.forEach { vcsRoot ->
                vcsRoot.path.path.takeIf { it.isNotBlank() }?.let { p ->
                    runCatching { roots.add(Path.of(p).toAbsolutePath().normalize()) }
                }
            }
        }
        roots.addAll(knownRepoRoots)
        return roots
    }

    private fun recordTrustedRepoRoots(urlPath: String, bodyText: String) {
        val cleanPath = urlPath.substringBefore('?')
        val isSession = Regex("^/api/r/[^/]+/session$").matches(cleanPath)
        val isRepos = cleanPath == "/api/repos" || cleanPath == "/api/start/context"
        if (!isSession && !isRepos) return
        runCatching {
            val parsed = JsonParser.parseString(bodyText)
            fun addRoot(raw: String?) {
                if (!raw.isNullOrBlank() && !raw.contains('\u0000')) {
                    runCatching { knownRepoRoots.add(Path.of(raw).toAbsolutePath().normalize()) }
                }
            }
            when {
                isSession && parsed.isJsonObject -> {
                    parsed.asJsonObject.getAsJsonObject("ledger")?.getAsJsonArray("repos")?.forEach { el ->
                        if (el.isJsonObject) addRoot(el.asJsonObject.get("root")?.takeIf { it.isJsonPrimitive }?.asString)
                    }
                }
                parsed.isJsonArray -> {
                    parsed.asJsonArray.forEach { el ->
                        if (el.isJsonObject) addRoot(el.asJsonObject.get("path")?.takeIf { it.isJsonPrimitive }?.asString)
                    }
                }
                parsed.isJsonObject -> {
                    val obj = parsed.asJsonObject
                    addRoot(obj.get("path")?.takeIf { it.isJsonPrimitive }?.asString)
                    obj.getAsJsonArray("repos")?.forEach { el ->
                        if (el.isJsonObject) addRoot(el.asJsonObject.get("path")?.takeIf { it.isJsonPrimitive }?.asString)
                    }
                }
            }
        }
    }

    fun addLogListener(listener: (String) -> Unit) {
        logListeners.add(listener)
    }

    fun removeLogListener(listener: (String) -> Unit) {
        logListeners.remove(listener)
    }

    fun appendLog(line: String) {
        log.info(line)
        synchronized(logLock) {
            logLines.addLast(line)
            while (logLines.size > MAX_LOG_LINES) {
                logLines.removeFirst()
            }
        }
        logListeners.forEach { it(line) }
    }

    fun getLogs(): String = synchronized(logLock) { logLines.joinToString("\n") }

    fun clearLogs() {
        synchronized(logLock) { logLines.clear() }
    }

    fun addStatusListener(listener: (ServerStatus) -> Unit) {
        statusListeners.add(listener)
    }

    fun removeStatusListener(listener: (ServerStatus) -> Unit) {
        statusListeners.remove(listener)
    }

    fun addProgressListener(listener: (Triple<Int, Int, String>?) -> Unit) {
        progressListeners.add(listener)
    }

    fun removeProgressListener(listener: (Triple<Int, Int, String>?) -> Unit) {
        progressListeners.remove(listener)
    }

    fun addReviewRefreshListener(listener: () -> Unit) {
        reviewRefreshListeners.add(listener)
    }

    fun removeReviewRefreshListener(listener: () -> Unit) {
        reviewRefreshListeners.remove(listener)
    }

    fun notifyReviewProgress(reviewed: Int, total: Int, reviewId: String) {
        val next = if (total > 0) Triple(reviewed, total, reviewId) else null
        activeProgress = next
        progressListeners.forEach { it(next) }
    }

    fun notifyReviewsChanged() {
        reviewRefreshListeners.forEach { it() }
    }

    private fun updateStatus(next: ServerStatus) {
        status = next
        statusListeners.forEach { it(next) }
    }

    fun ensureRunning(): HeadlessHandshake {
        check(!disposed) { "Hunkweave server service was disposed." }
        check(!manuallyStopped) { "Hunkweave server was stopped. Start it from the Hunkweave tool window." }
        val current = status
        if (current is ServerStatus.Running && process?.isAlive == true) {
            return current.handshake
        }

        val future: CompletableFuture<HeadlessHandshake>
        val shouldStart: Boolean
        synchronized(lock) {
            check(!manuallyStopped) { "Hunkweave server was stopped. Start it from the Hunkweave tool window." }
            val again = status
            if (again is ServerStatus.Running && process?.isAlive == true) {
                return again.handshake
            }
            val existing = inFlightStart
            if (existing != null) {
                future = existing
                shouldStart = false
            } else {
                future = CompletableFuture()
                inFlightStart = future
                shouldStart = true
            }
        }

        if (shouldStart) {
            ApplicationManager.getApplication().executeOnPooledThread {
                try {
                    val handshake = startProcessBlocking()
                    future.complete(handshake)
                } catch (t: Throwable) {
                    future.completeExceptionally(t)
                } finally {
                    synchronized(lock) {
                        inFlightStart = null
                    }
                }
            }
        }

        return try {
            future.get()
        } catch (ex: java.util.concurrent.ExecutionException) {
            throw (ex.cause ?: ex)
        }
    }

    fun restart(): HeadlessHandshake {
        manuallyStopped = false
        stopProcess()
        return ensureRunning()
    }

    fun start(): HeadlessHandshake {
        manuallyStopped = false
        return ensureRunning()
    }

    fun stop() {
        manuallyStopped = true
        appendLog("[sidecar] stopping server")
        stopProcess()
    }

    fun checkForCliUpdates(): CliUpgradeResult = execCliUpgrade(checkOnly = true)

    fun upgradeCli(): CliUpgradeResult = execCliUpgrade(checkOnly = false)

    private fun execCliUpgrade(checkOnly: Boolean): CliUpgradeResult {
        val pluginVersion = installedPluginVersion()
        val configured = HunkweaveSettings.getInstance().state.binaryPath
        val command = HunkweaveBinaryResolver.resolveBinary(
            configuredPath = configured,
            expectedVersion = pluginVersion
        )?.command ?: "hunkweave"
        val args = if (checkOnly) listOf(command, "upgrade", "--check", "--json")
        else listOf(command, "upgrade", "--json")
        appendLog("[upgrade] running ${args.joinToString(" ")}")

        val proc = ProcessBuilder(args).start()
        val stdoutBuf = StringBuilder()
        val stderrBuf = StringBuilder()
        val outThread = Thread({
            proc.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                stdoutBuf.append(reader.readText())
            }
        }, "hunkweave-upgrade-stdout").apply { isDaemon = true; start() }
        val errThread = Thread({
            proc.errorStream.bufferedReader(Charsets.UTF_8).use { reader ->
                stderrBuf.append(reader.readText())
            }
        }, "hunkweave-upgrade-stderr").apply { isDaemon = true; start() }

        val timeoutSecs = if (checkOnly) 25L else 120L
        val finished = proc.waitFor(timeoutSecs, TimeUnit.SECONDS)
        if (!finished) {
            proc.destroyForcibly()
            val msg = "Timed out after ${timeoutSecs}s running ${args.joinToString(" ")}"
            appendLog("[upgrade] failed: $msg")
            error(msg)
        }
        outThread.join(2_000)
        errThread.join(2_000)

        val stdout = stdoutBuf.toString().trim()
        val stderr = stderrBuf.toString().trim()
        if (stderr.isNotEmpty()) {
            stderr.lineSequence().forEach { appendLog("[upgrade] $it") }
        }
        if (proc.exitValue() != 0) {
            val detail = stderr.ifEmpty { stdout.ifEmpty { "exit code ${proc.exitValue()}" } }
            if (detail.contains("unexpected argument '--json'")) {
                val friendly =
                    "The installed hunkweave CLI is older than this plugin and does not support `--json`. " +
                        "Run `hunkweave upgrade` in your terminal or set Settings -> Tools -> Hunkweave -> Binary path."
                appendLog("[upgrade] failed: $friendly")
                error(friendly)
            }
            appendLog("[upgrade] failed: $detail")
            error(detail)
        }
        return gson.fromJson(stdout, CliUpgradeResult::class.java)
            ?: error("Could not parse JSON output from `hunkweave upgrade`: $stdout")
    }

    private fun installedPluginVersion(): String? =
        runCatching {
            HunkweaveServerService::class.java.classLoader
                .getResourceAsStream("hunkweave-plugin.properties")
                ?.use { stream ->
                    Properties().apply { load(stream) }.getProperty("version")
                }
        }.getOrNull()?.trim()?.takeIf { it.isNotEmpty() }

    private fun resolveOrPromptDownload(pluginVersion: String?): ResolvedBinary {
        val configured = HunkweaveSettings.getInstance().state.binaryPath
        HunkweaveBinaryResolver.resolveBinary(
            configuredPath = configured,
            expectedVersion = pluginVersion
        )?.let { return it }

        var userAgreed = false
        ApplicationManager.getApplication().invokeAndWait {
            if (project.isDisposed) return@invokeAndWait
            val choice = Messages.showYesNoDialog(
                project,
                "Hunkweave CLI ($pluginVersion) was not found on PATH.\n\nDownload the verified Hunkweave release binary from GitHub?",
                "Install Hunkweave Binary",
                "Download",
                "Cancel",
                Messages.getQuestionIcon()
            )
            userAgreed = (choice == Messages.YES)
        }
        if (!userAgreed) {
            error("Hunkweave CLI binary not found. Install hunkweave on PATH or set Tools -> Hunkweave -> Binary path.")
        }
        return HunkweaveBinaryResolver.downloadLatestBinary(expectedVersion = pluginVersion)
    }

    private fun startProcessBlocking(): HeadlessHandshake {
        updateStatus(ServerStatus.Starting)
        try {
            val pluginVersion = installedPluginVersion()
            val resolved = resolveOrPromptDownload(pluginVersion)
            val pb = ProcessBuilder(
                resolved.command,
                "serve",
                "--headless",
                "--json",
                "--exit-on-stdin-eof"
            )
            appendLog("[sidecar] starting ${resolved.command} (source=${resolved.source})")
            synchronized(lock) {
                check(!manuallyStopped && !disposed) { "Hunkweave server was stopped while starting." }
                val proc = pb.start()
                process = proc
            }
            val proc = synchronized(lock) { process } ?: error("Hunkweave process failed to start")

            val stderrReader = BufferedReader(InputStreamReader(proc.errorStream, Charsets.UTF_8))
            val stderrTail = CopyOnWriteArrayList<String>()
            Thread({
                stderrReader.useLines { lines ->
                    lines.forEach { line ->
                        appendLog("[server] $line")
                        stderrTail.add(line)
                        while (stderrTail.size > 20) stderrTail.removeAt(0)
                    }
                }
            }, "hunkweave-stderr").apply { isDaemon = true }.start()

            val stdoutReader = BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8))
            val handshakeFuture = CompletableFuture<HeadlessHandshake?>()
            // A dedicated reader thread keeps the timeout real: a blocking readLine() on this thread could never time out.
            Thread({
                runCatching {
                    var seen = false
                    while (true) {
                        val line = stdoutReader.readLine() ?: break
                        if (seen) {
                            log.debug(line)
                            continue
                        }
                        val trimmed = line.trim()
                        if (!trimmed.startsWith("{")) continue
                        val parsed = runCatching { gson.fromJson(trimmed, HeadlessHandshake::class.java) }.getOrNull()
                        if (parsed != null && parsed.base_url.isNotBlank() && parsed.token.isNotBlank()) {
                            seen = true
                            handshakeFuture.complete(parsed.copy(base_url = parsed.base_url.trimEnd('/')))
                        }
                    }
                }
                handshakeFuture.complete(null)
            }, "hunkweave-stdout").apply { isDaemon = true }.start()

            val ready = try {
                handshakeFuture.get(15, TimeUnit.SECONDS)
            } catch (_: java.util.concurrent.TimeoutException) {
                null
            }
            if (ready == null) {
                synchronized(lock) { if (process === proc) process = null }
                runCatching { proc.destroyForcibly() }
                error("Timed out waiting for hunkweave handshake${if (stderrTail.isNotEmpty()) ": ${stderrTail.last()}" else ""}")
            }

            Thread({
                val code = runCatching { proc.waitFor() }.getOrElse { -1 }
                val wasCurrentProcess = synchronized(lock) {
                    if (process === proc) {
                        process = null
                        true
                    } else {
                        false
                    }
                }
                if (wasCurrentProcess && status is ServerStatus.Running) {
                    appendLog("[sidecar] exited (code=$code)")
                    updateStatus(ServerStatus.Stopped("Sidecar exited (code=$code)"))
                }
            }, "hunkweave-waiter").apply { isDaemon = true }.start()

            val shouldAnnounceRunning = synchronized(lock) {
                if (manuallyStopped || disposed || process !== proc) {
                    if (process === proc) process = null
                    false
                } else {
                    true
                }
            }
            if (!shouldAnnounceRunning) {
                runCatching { proc.destroyForcibly() }
                error("Hunkweave server was stopped while starting.")
            }
            appendLog("[sidecar] ready at ${ready.base_url} (v${ready.server_version}, pid=${ready.pid})")
            updateStatus(ServerStatus.Running(ready, resolved.source))
            maybeWarnVersionDrift(ready, resolved.source, pluginVersion)
            return ready
        } catch (t: Throwable) {
            if (!manuallyStopped) {
                appendLog("[error] ${t.message ?: t}")
            }
            updateStatus(ServerStatus.Stopped(if (manuallyStopped) null else t.message))
            throw t
        }
    }

    private fun maybeWarnVersionDrift(
        handshake: HeadlessHandshake,
        source: BinarySource,
        pluginVersion: String?
    ) {
        if (warnedVersionDrift) return
        val apiMismatch = handshake.api_version != 1
        val olderServer = source != BinarySource.CACHED &&
            pluginVersion != null &&
            HunkweaveBinaryResolver.isServerOlderThan(handshake.server_version, pluginVersion)
        if (!apiMismatch && !olderServer) return

        warnedVersionDrift = true
        val msg = if (apiMismatch) {
            "Hunkweave CLI (${handshake.server_version}) reported API v${handshake.api_version}, expected v1. Run `hunkweave upgrade` or update Tools -> Hunkweave -> Binary path."
        } else {
            "Hunkweave CLI ${handshake.server_version} on ${source.name.lowercase()} is older than plugin $pluginVersion. Run `hunkweave upgrade` to avoid missing features."
        }
        log.warn(msg)
        runCatching {
            Notifications.Bus.notify(
                Notification("Hunkweave", "Hunkweave CLI update recommended", msg, NotificationType.WARNING),
                project
            )
        }
    }

    fun apiRequest(urlPath: String, method: String = "GET", body: String? = null): ApiProxyResult {
        val handshake = ensureRunning()
        val uri = resolveSidecarApiUri(handshake.base_url, urlPath)
        val builder = HttpRequest.newBuilder()
            .uri(uri)
            .header("Authorization", "Bearer ${handshake.token}")
            .timeout(Duration.ofSeconds(120))

        val publisher = if (body != null) {
            builder.header("Content-Type", "application/json")
            HttpRequest.BodyPublishers.ofString(body)
        } else {
            HttpRequest.BodyPublishers.noBody()
        }
        builder.method(method, publisher)

        val response = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofString())
        val code = response.statusCode()
        val bodyText = response.body()
        if (code in 200..299) {
            recordTrustedRepoRoots(urlPath, bodyText)
        }
        return ApiProxyResult(ok = code in 200..299, status = code, bodyText = bodyText)
    }

    fun openSseStream(
        urlPath: String,
        method: String,
        body: String?,
        cancelled: AtomicBoolean,
        onEvent: (event: String, data: String) -> Unit,
        onDone: () -> Unit,
        onError: (message: String, status: Int?) -> Unit
    ) {
        try {
            val handshake = ensureRunning()
            val builder = HttpRequest.newBuilder()
                .uri(resolveSidecarApiUri(handshake.base_url, urlPath))
                .header("Authorization", "Bearer ${handshake.token}")
                .header("Accept", "text/event-stream")
                .timeout(Duration.ofMinutes(15))

            if (method.equals("POST", ignoreCase = true)) {
                builder.header("Content-Type", "application/json")
                builder.POST(HttpRequest.BodyPublishers.ofString(body ?: "{}"))
            } else {
                builder.GET()
            }

            val response = httpClient.send(builder.build(), HttpResponse.BodyHandlers.ofInputStream())
            val watch = StreamWatch(cancelled, response.body())
            if (streamWatchdog.isShutdown) cancelled.set(true)
            activeStreams.add(watch)
            try {
            val statusCode = response.statusCode()
            if (statusCode !in 200..299) {
                val raw = response.body().bufferedReader(Charsets.UTF_8).readText()
                val msg = runCatching {
                    JsonParser.parseString(raw).asJsonObject.get("error")?.asString
                }.getOrNull() ?: raw.trim().ifEmpty { "HTTP $statusCode" }
                onError(msg, statusCode)
                return
            }

            BufferedReader(InputStreamReader(response.body(), Charsets.UTF_8)).use { reader ->
                var eventName = "message"
                val dataLines = mutableListOf<String>()

                fun flushEvent() {
                    if (dataLines.isNotEmpty()) {
                        onEvent(eventName, dataLines.joinToString("\n"))
                    }
                    eventName = "message"
                    dataLines.clear()
                }

                while (!cancelled.get()) {
                    val line = reader.readLine() ?: break
                    if (line.isEmpty()) {
                        flushEvent()
                        continue
                    }
                    if (line.startsWith(":")) continue
                    when {
                        line.startsWith("event:") -> eventName = line.substring(6).trim()
                        line.startsWith("data:") -> dataLines.add(line.substring(5).trimStart())
                    }
                }
                if (!cancelled.get()) {
                    flushEvent()
                    onDone()
                }
            }
            } finally {
                activeStreams.remove(watch)
                runCatching { response.body().close() }
            }
        } catch (t: Throwable) {
            if (!cancelled.get()) {
                onError(t.message ?: t.toString(), null)
            }
        }
    }

    private fun stopProcess() {
        val proc: Process?
        synchronized(lock) {
            proc = process
            process = null
        }
        if (proc != null) {
            runCatching { proc.outputStream.close() }
            if (!proc.waitFor(500, TimeUnit.MILLISECONDS)) {
                proc.destroyForcibly()
            }
        }
        updateStatus(ServerStatus.Stopped())
    }

    override fun dispose() {
        disposed = true
        stopProcess()
        activeStreams.forEach { it.cancelled.set(true) }
        statusListeners.clear()
        progressListeners.clear()
        reviewRefreshListeners.clear()
        logListeners.clear()
        runCatching { streamWatchdog.shutdownNow() }
    }

    companion object {
        private const val MAX_LOG_LINES = 2000

        /** Validates and resolves a webview-supplied sidecar API path strictly against `baseUrl`. */
        fun resolveSidecarApiUri(baseUrl: String, urlPath: String): URI {
            if (urlPath.isBlank() || !urlPath.startsWith("/api/") || urlPath.startsWith("//")) {
                throw IllegalArgumentException("Refusing invalid sidecar API path")
            }
            if (urlPath.any { it == '@' || it == '\\' || it.code <= 0x1f || it.code == 0x7f }) {
                throw IllegalArgumentException("Refusing invalid sidecar API path")
            }
            val baseUri = URI.create(baseUrl)
            val resolved = baseUri.resolve(urlPath)
            val resolvedPath = resolved.path ?: ""
            if (
                resolved.scheme != baseUri.scheme ||
                resolved.host != baseUri.host ||
                resolved.port != baseUri.port ||
                resolved.userInfo != null ||
                !resolvedPath.startsWith("/api/")
            ) {
                throw IllegalArgumentException("Refusing invalid sidecar API path")
            }
            return resolved
        }

        fun getInstance(project: Project): HunkweaveServerService =
            project.getService(HunkweaveServerService::class.java)
    }
}
