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
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.Properties
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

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

    fun addStatusListener(listener: (ServerStatus) -> Unit) {
        statusListeners.add(listener)
    }

    fun addProgressListener(listener: (Triple<Int, Int, String>?) -> Unit) {
        progressListeners.add(listener)
    }

    fun addReviewRefreshListener(listener: () -> Unit) {
        reviewRefreshListeners.add(listener)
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
        val current = status
        if (current is ServerStatus.Running && process?.isAlive == true) {
            return current.handshake
        }

        val future: CompletableFuture<HeadlessHandshake>
        val shouldStart: Boolean
        synchronized(lock) {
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
        stopProcess()
        return ensureRunning()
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
            val proc = pb.start()
            synchronized(lock) {
                process = proc
            }

            val stderrReader = BufferedReader(InputStreamReader(proc.errorStream, Charsets.UTF_8))
            val stderrTail = CopyOnWriteArrayList<String>()
            Thread({
                stderrReader.useLines { lines ->
                    lines.forEach { line ->
                        log.info("[hunkweave] $line")
                        stderrTail.add(line)
                        while (stderrTail.size > 20) stderrTail.removeAt(0)
                    }
                }
            }, "hunkweave-stderr").apply { isDaemon = true }.start()

            val stdoutReader = BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8))
            var handshake: HeadlessHandshake? = null
            val deadline = System.currentTimeMillis() + 15_000
            while (System.currentTimeMillis() < deadline) {
                val line = stdoutReader.readLine() ?: break
                val trimmed = line.trim()
                if (trimmed.startsWith("{")) {
                    val parsed = runCatching { gson.fromJson(trimmed, HeadlessHandshake::class.java) }.getOrNull()
                    if (parsed != null && parsed.base_url.isNotBlank() && parsed.token.isNotBlank()) {
                        handshake = parsed.copy(base_url = parsed.base_url.trimEnd('/'))
                        break
                    }
                }
            }

            val ready = handshake
                ?: error("Timed out waiting for hunkweave handshake${if (stderrTail.isNotEmpty()) ": ${stderrTail.last()}" else ""}")

            // Drain any extra stdout asynchronously so child never blocks
            Thread({
                runCatching { stdoutReader.useLines { lines -> lines.forEach { log.debug(it) } } }
            }, "hunkweave-stdout").apply { isDaemon = true }.start()

            Thread({
                val code = runCatching { proc.waitFor() }.getOrElse { -1 }
                synchronized(lock) {
                    if (process === proc) {
                        process = null
                    }
                }
                if (status is ServerStatus.Running) {
                    updateStatus(ServerStatus.Stopped("Sidecar exited (code=$code)"))
                }
            }, "hunkweave-waiter").apply { isDaemon = true }.start()

            updateStatus(ServerStatus.Running(ready, resolved.source))
            maybeWarnVersionDrift(ready, resolved.source, pluginVersion)
            return ready
        } catch (t: Throwable) {
            updateStatus(ServerStatus.Stopped(t.message))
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
        val uri = URI.create("${handshake.base_url}$urlPath")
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
        return ApiProxyResult(ok = code in 200..299, status = code, bodyText = response.body())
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
                .uri(URI.create("${handshake.base_url}$urlPath"))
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
        stopProcess()
    }

    companion object {
        fun getInstance(project: Project): HunkweaveServerService =
            project.getService(HunkweaveServerService::class.java)
    }
}
