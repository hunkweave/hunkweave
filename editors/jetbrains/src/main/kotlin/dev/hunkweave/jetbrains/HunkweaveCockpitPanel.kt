package dev.hunkweave.jetbrains

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vcs.changes.ChangeListManager
import com.intellij.openapi.vcs.changes.actions.diff.ShowDiffAction
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.ui.JBColor
import com.intellij.ui.jcef.JBCefApp
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.callback.CefCallback
import org.cef.handler.CefRequestHandlerAdapter
import org.cef.handler.CefResourceHandler
import org.cef.handler.CefResourceHandlerAdapter
import org.cef.handler.CefResourceRequestHandler
import org.cef.handler.CefResourceRequestHandlerAdapter
import org.cef.misc.IntRef
import org.cef.misc.StringRef
import org.cef.network.CefRequest
import org.cef.network.CefResponse
import java.awt.BorderLayout
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.SwingConstants

private data class PendingContextFork(
    val reviewId: String,
    val item: Map<String, String>
)

class HunkweaveCockpitPanel(
    private val project: Project,
    initialPath: String = "/"
) : Disposable {
    private val log = Logger.getInstance(HunkweaveCockpitPanel::class.java)
    private val gson = Gson()
    private val server = HunkweaveServerService.getInstance(project)
    private val noteMarkers = HunkweaveReviewNoteMarkers.getInstance(project)
    private val streamCancels = ConcurrentHashMap<String, AtomicBoolean>()
    private val reviewIds = ConcurrentHashMap.newKeySet<String>()
    private val contextLock = Any()
    private val browserLock = Any()
    private val pendingContextItems = mutableListOf<Map<String, String>>()
    private val pendingContextForks = mutableListOf<PendingContextFork>()
    private val disposed = AtomicBoolean(false)
    private var detachRequestHandler: (() -> Unit)? = null
    private var jcefBrowser: JBCefBrowser? = null
    private var jsQuery: JBCefJSQuery? = null
    @Volatile private var webReady = false
    private var pendingNoteFocus: Map<String, String?>? = null

    @Volatile
    private var currentInitialPath: String = initialPath

    private val executeJs: ((String) -> Unit)?
    val component: JComponent

    init {
        HunkweaveReviewNoteMarkers.reviewIdFromRoute(initialPath)?.let {
            reviewIds.add(it)
            noteMarkers.activateReview(it)
        } ?: noteMarkers.activateReview(null)
        val jcefAttempt = runCatching {
            if (!JBCefApp.isSupported()) null else createJcefView()
        }
        jcefAttempt.exceptionOrNull()?.let { err ->
            log.warn("Failed to initialize JCEF browser view", err)
        }
        val pair = jcefAttempt.getOrNull()
        if (pair == null) {
            executeJs = null
            component = JPanel(BorderLayout()).apply {
                add(
                    JLabel(
                        "JCEF embedded browser is unavailable in this IDE runtime. Enable the bundled Web Browser (JCEF) plugin.",
                        SwingConstants.CENTER
                    ),
                    BorderLayout.CENTER
                )
            }
        } else {
            component = pair.first
            executeJs = pair.second
        }
    }

    private fun createJcefView(): Pair<JComponent, (String) -> Unit> {
        val jcef = JBCefBrowser.createBuilder()
            .setOffScreenRendering(false)
            .build()
        jcefBrowser = jcef

        val query = JBCefJSQuery.create(jcef as JBCefBrowserBase)
        jsQuery = query
        query.addHandler { rawJson ->
            handleWebMessage(rawJson)
            null
        }
        val bridgeCallJs = query.inject("msg")

        val client = jcef.jbCefClient
        val requestHandler = object : CefRequestHandlerAdapter() {
            override fun getResourceRequestHandler(
                cefBrowser: CefBrowser?,
                frame: CefFrame?,
                request: CefRequest?,
                isNavigation: Boolean,
                isDownload: Boolean,
                requestInitiator: String?,
                disableDefaultHandling: org.cef.misc.BoolRef?
            ): CefResourceRequestHandler? {
                val url = request?.url ?: return null
                if (!url.startsWith("http://hunkweave.local/")) return null
                return object : CefResourceRequestHandlerAdapter() {
                    override fun getResourceHandler(
                        b: CefBrowser?,
                        f: CefFrame?,
                        req: CefRequest?
                    ): CefResourceHandler = createStaticResourceHandler(req?.url ?: url, bridgeCallJs)
                }
            }
        }
        client.addRequestHandler(requestHandler, jcef.cefBrowser)
        detachRequestHandler = {
            client.removeRequestHandler(requestHandler, jcef.cefBrowser)
        }

        jcef.loadURL("http://hunkweave.local/")

        ApplicationManager.getApplication().messageBus.connect(this).subscribe(
            LafManagerListener.TOPIC,
            LafManagerListener {
                postToWeb(gson.toJson(mapOf("type" to "theme", "theme" to currentIdeTheme())))
            }
        )

        return jcef.component to { js ->
            synchronized(browserLock) {
                if (!disposed.get()) {
                    jcef.cefBrowser.executeJavaScript(js, "http://hunkweave.local/", 0)
                }
            }
        }
    }

    private fun currentIdeTheme(): String = if (JBColor.isBright()) "light" else "dark"

    fun navigate(path: String) {
        currentInitialPath = path
        val reviewId = HunkweaveReviewNoteMarkers.reviewIdFromRoute(path)
        if (reviewId == null) {
            noteMarkers.activateReview(null)
        } else {
            reviewIds.add(reviewId)
            noteMarkers.activateReview(reviewId)
        }
        val payload = gson.toJson(mapOf("type" to "navigate", "path" to path))
        postToWeb(payload)
    }

    private fun postToWeb(jsonPayload: String) {
        val runner = executeJs ?: return
        runner("window.dispatchEvent(new MessageEvent('message', { data: $jsonPayload }));")
    }

    private fun handleWebMessage(rawJson: String) {
        if (disposed.get()) return
        val msg: JsonObject = runCatching {
            JsonParser.parseString(rawJson).asJsonObject
        }.getOrElse { return }

        when (msg.get("type")?.asString) {
            "webview-ready" -> {
                val (pending, pendingForks, pendingFocus) = synchronized(contextLock) {
                    webReady = true
                    Triple(
                        pendingContextItems.toList().also { pendingContextItems.clear() },
                        pendingContextForks.toList().also { pendingContextForks.clear() },
                        pendingNoteFocus.also { pendingNoteFocus = null }
                    )
                }
                pending.forEach(::postContextItem)
                pendingForks.forEach(::postContextFork)
                pendingFocus?.let(::postNoteFocus)
            }
            "api-request" -> {
                val id = msg.get("id")?.asString ?: return
                val method = msg.get("method")?.asString ?: "GET"
                val url = msg.get("url")?.asString ?: return
                val body = msg.get("body")?.takeIf { !it.isJsonNull }?.asString

                ApplicationManager.getApplication().executeOnPooledThread {
                    val responseMap = try {
                        val res = server.apiRequest(url, method, body)
                        if (method != "GET" && url.startsWith("/api/")) {
                            server.notifyReviewsChanged()
                        }
                        mapOf(
                            "type" to "api-response",
                            "id" to id,
                            "ok" to res.ok,
                            "status" to res.status,
                            "bodyText" to res.bodyText
                        )
                    } catch (t: Throwable) {
                        mapOf(
                            "type" to "api-response",
                            "id" to id,
                            "ok" to false,
                            "status" to 502,
                            "bodyText" to (t.message ?: t.toString())
                        )
                    }
                    postToWeb(gson.toJson(responseMap))
                }
            }

            "sse-get-start" -> {
                val id = msg.get("id")?.asString ?: return
                val url = msg.get("url")?.asString ?: return
                val cancelled = AtomicBoolean(false)
                streamCancels[id] = cancelled
                ApplicationManager.getApplication().executeOnPooledThread {
                    try {
                        server.openSseStream(
                            urlPath = url,
                            method = "GET",
                            body = null,
                            cancelled = cancelled,
                            onEvent = { _, data ->
                                postToWeb(
                                    gson.toJson(
                                        mapOf("type" to "sse-get-message", "id" to id, "data" to data)
                                    )
                                )
                            },
                            onDone = {},
                            onError = { error, _ ->
                                postToWeb(
                                    gson.toJson(
                                        mapOf("type" to "sse-get-error", "id" to id, "error" to error)
                                    )
                                )
                            }
                        )
                    } finally {
                        streamCancels.remove(id)
                    }
                }
            }

            "sse-post-start" -> {
                val id = msg.get("id")?.asString ?: return
                val url = msg.get("url")?.asString ?: return
                val body = msg.get("body")?.takeIf { !it.isJsonNull }?.asString ?: "{}"
                val cancelled = AtomicBoolean(false)
                streamCancels[id] = cancelled
                ApplicationManager.getApplication().executeOnPooledThread {
                    try {
                        server.openSseStream(
                            urlPath = url,
                            method = "POST",
                            body = body,
                            cancelled = cancelled,
                            onEvent = { event, data ->
                                postToWeb(
                                    gson.toJson(
                                        mapOf(
                                            "type" to "sse-post-event",
                                            "id" to id,
                                            "event" to event,
                                            "data" to data
                                        )
                                    )
                                )
                            },
                            onDone = {
                                postToWeb(gson.toJson(mapOf("type" to "sse-post-done", "id" to id)))
                            },
                            onError = { error, status ->
                                val payload = mutableMapOf<String, Any?>(
                                    "type" to "sse-post-error",
                                    "id" to id,
                                    "error" to error
                                )
                                if (status != null) payload["status"] = status
                                postToWeb(gson.toJson(payload))
                            }
                        )
                    } finally {
                        streamCancels.remove(id)
                    }
                }
            }

            "sse-abort" -> {
                val id = msg.get("id")?.asString ?: return
                streamCancels.remove(id)?.set(true)
            }

            "open-file" -> {
                val repoRoot = msg.get("repoRoot")?.asString ?: return
                val relPath = msg.get("relPath")?.asString ?: return
                val line = runCatching { msg.get("line")?.asInt }.getOrNull() ?: 1
                openWorkspaceFile(repoRoot, relPath, line)
            }

            "code-action" -> {
                val repoRoot = msg.get("repoRoot")?.asString ?: return
                val relPath = msg.get("relPath")?.asString ?: return
                val line = runCatching { msg.get("line")?.asInt }.getOrNull() ?: 1
                val action = msg.get("action")?.asString ?: return
                val symbolName = msg.get("symbolName")?.takeIf { !it.isJsonNull }?.asString
                if (action != "hover" && action != "definition") return
                invokeCodeAction(repoRoot, relPath, line, action, symbolName)
            }

            "open-native-diff" -> {
                val repoRoot = msg.get("repoRoot")?.asString ?: return
                val relPath = msg.get("relPath")?.asString ?: return
                openNativeDiff(repoRoot, relPath)
            }

            "review-progress" -> {
                val reviewed = runCatching { msg.get("reviewed")?.asInt }.getOrNull() ?: 0
                val total = runCatching { msg.get("total")?.asInt }.getOrNull() ?: 0
                val reviewId = msg.get("reviewId")?.asString ?: ""
                server.notifyReviewProgress(reviewed, total, reviewId)
            }

            "review-notes" -> {
                val reviewId = msg.get("reviewId")?.takeIf { !it.isJsonNull }?.asString ?: return
                val markers = msg.getAsJsonArray("markers")?.mapNotNull { element ->
                    if (!element.isJsonObject) return@mapNotNull null
                    val marker = element.asJsonObject
                    val repoRoot = marker.get("repoRoot")?.takeIf { it.isJsonPrimitive }?.asString
                        ?: return@mapNotNull null
                    val noteId = marker.get("noteId")?.takeIf { it.isJsonPrimitive }?.asString
                        ?: return@mapNotNull null
                    val relPath = marker.get("relPath")?.takeIf { it.isJsonPrimitive }?.asString
                        ?: return@mapNotNull null
                    val lineStart = runCatching {
                        marker.get("lineStart")?.takeIf { it.isJsonPrimitive }?.asInt
                    }.getOrNull()?.takeIf { it > 0 } ?: return@mapNotNull null
                    val body = marker.get("body")?.takeIf { it.isJsonPrimitive }?.asString
                        ?: return@mapNotNull null
                    val severity = marker.get("severity")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                        ?.asString
                    val changed = marker.get("changed")?.takeIf { it.isJsonPrimitive }?.asBoolean
                        ?: false
                    val hunkId = marker.get("hunkId")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                        ?.asString
                    val contentHash = marker.get("contentHash")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }
                        ?.asString
                    HunkweaveReviewNoteMarker(
                        noteId, hunkId, contentHash, repoRoot, relPath, lineStart, body, severity, changed
                    )
                }.orEmpty()
                reviewIds.add(reviewId)
                noteMarkers.updateReviewNotes(reviewId, markers)
            }
        }
    }

    fun focusNote(noteId: String, hunkId: String?, contentHash: String?) {
        val reviewId = HunkweaveReviewNoteMarkers.reviewIdFromRoute(currentInitialPath) ?: return
        val payload = mapOf(
            "reviewId" to reviewId,
            "noteId" to noteId,
            "hunkId" to hunkId,
            "contentHash" to contentHash
        )
        val sendNow = synchronized(contextLock) {
            if (webReady) true else {
                pendingNoteFocus = payload
                false
            }
        }
        if (sendNow) postNoteFocus(payload)
    }

    private fun postNoteFocus(note: Map<String, String?>) {
        postToWeb(gson.toJson(mapOf("type" to "focus-note", "note" to note)))
    }

    fun addContextItem(name: String, content: String) {
        val item = mapOf("name" to name, "content" to content)
        val sendNow = synchronized(contextLock) {
            if (webReady) true else {
                pendingContextItems.add(item)
                false
            }
        }
        if (sendNow) postContextItem(item)
    }

    private fun postContextItem(item: Map<String, String>) {
        postToWeb(gson.toJson(mapOf("type" to "add-context", "item" to item)))
    }

    fun addContextToReview(reviewId: String, name: String, content: String) {
        val request = PendingContextFork(reviewId, mapOf("name" to name, "content" to content))
        val sendNow = synchronized(contextLock) {
            if (webReady) true else {
                pendingContextForks.add(request)
                false
            }
        }
        if (sendNow) postContextFork(request)
    }

    private fun postContextFork(request: PendingContextFork) {
        postToWeb(
            gson.toJson(
                mapOf(
                    "type" to "add-context-to-review",
                    "request" to mapOf("reviewId" to request.reviewId, "item" to request.item)
                )
            )
        )
    }

    private fun openWorkspaceFile(repoRoot: String, relPath: String, line: Int) {
        val absPath = HunkweaveReviewNoteMarkers.resolveRepoPath(repoRoot, relPath) ?: run {
            log.warn("Refusing to open path outside repository root: $relPath")
            return
        }
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val vFile = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(absPath)
            if (vFile == null) {
                log.warn("Could not find file in local filesystem: $absPath")
                return@invokeLater
            }
            OpenFileDescriptor(project, vFile, maxOf(0, line - 1), 0).navigate(true)
        }
    }

    private fun invokeCodeAction(
        repoRoot: String,
        relPath: String,
        line: Int,
        action: String,
        symbolName: String?
    ) {
        val absPath = HunkweaveReviewNoteMarkers.resolveRepoPath(repoRoot, relPath) ?: run {
            log.warn("Refusing to run code action outside repository root: $relPath")
            return
        }
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val vFile = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(absPath)
            if (vFile == null) {
                log.warn("Could not find file for IDE code action: $absPath")
                return@invokeLater
            }
            val descriptor = OpenFileDescriptor(project, vFile, maxOf(0, line - 1), 0)
            val editor = FileEditorManager.getInstance(project)
                .openEditor(descriptor, true)
                .filterIsInstance<TextEditor>()
                .firstOrNull()
                ?.editor
                ?: return@invokeLater
            val document = editor.document
            if (document.lineCount == 0) return@invokeLater
            val lineIndex = (line - 1).coerceIn(0, document.lineCount - 1)
            val lineStart = document.getLineStartOffset(lineIndex)
            val lineEnd = document.getLineEndOffset(lineIndex)
            val lineText = document.charsSequence.subSequence(lineStart, lineEnd).toString()
            val symbol = symbolName?.let { Regex("[A-Za-z_$][\\w$]*").findAll(it).lastOrNull()?.value }
            val symbolColumn = symbol?.let(lineText::indexOf)?.takeIf { it >= 0 }
            val firstCodeColumn = lineText.indexOfFirst { !it.isWhitespace() }.coerceAtLeast(0)
            editor.caretModel.moveToOffset(lineStart + (symbolColumn ?: firstCodeColumn))
            val actionId = if (action == "hover") "QuickJavaDoc" else "GotoDeclaration"
            val ideAction = ActionManager.getInstance().getAction(actionId)
            if (ideAction == null) {
                log.warn("IDE action is unavailable: $actionId")
                return@invokeLater
            }
            ActionManager.getInstance().tryToExecute(
                ideAction,
                null,
                editor.contentComponent,
                "Hunkweave",
                true
            )
        }
    }

    private fun openNativeDiff(repoRoot: String, relPath: String) {
        val absPath = HunkweaveReviewNoteMarkers.resolveRepoPath(repoRoot, relPath) ?: run {
            log.warn("Refusing to open diff outside repository root: $relPath")
            return
        }
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val vFile = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(absPath)
            if (vFile == null) {
                log.warn("Could not find file for native diff: $absPath")
                return@invokeLater
            }
            val change = ChangeListManager.getInstance(project).getChange(vFile)
            if (change != null) {
                ShowDiffAction.showDiffForChange(project, listOf(change))
            } else {
                OpenFileDescriptor(project, vFile, 0, 0).navigate(true)
            }
        }
    }

    private fun createStaticResourceHandler(url: String, bridgeCallJs: String): CefResourceHandler {
        val rawPath = runCatching { java.net.URI.create(url).path }.getOrNull().orEmpty()
        val relPath = rawPath.trimStart('/').ifEmpty { "index.html" }
        val resourcePath = if (relPath.startsWith("r/")) "web/index.html" else "web/$relPath"
        val loader = HunkweaveCockpitPanel::class.java.classLoader
        val rawBytes = loader.getResourceAsStream(resourcePath)?.use { it.readBytes() }
            ?: loader.getResourceAsStream("web/index.html")?.use { it.readBytes() }

        val effectiveResource = if (loader.getResource(resourcePath) != null) resourcePath else "web/index.html"
        val bytes = if (rawBytes == null) {
            ByteArray(0)
        } else if (effectiveResource == "web/index.html") {
            val html = String(rawBytes, Charsets.UTF_8)
            val safeLiteral = gson.toJson(currentInitialPath).replace("<", "\\u003c")
            val themeLiteral = gson.toJson(currentIdeTheme()).replace("<", "\\u003c")
            val inject = """
                <script>
                  window.__HUNKWEAVE_INITIAL_PATH__ = $safeLiteral;
                  window.__HUNKWEAVE_INITIAL_THEME__ = $themeLiteral;
                  window.__HUNKWEAVE_JETBRAINS_POST__ = function(msg) {
                    $bridgeCallJs
                  };
                </script>
            """.trimIndent()
            val patched = when {
                html.contains("<head>") -> html.replaceFirst("<head>", "<head>\n    $inject")
                html.contains("</head>") -> html.replaceFirst("</head>", "    $inject\n  </head>")
                else -> "$inject\n$html"
            }
            patched.toByteArray(Charsets.UTF_8)
        } else {
            rawBytes
        }

        val mime = guessMimeType(effectiveResource)

        return object : CefResourceHandlerAdapter() {
            private var offset = 0

            override fun processRequest(req: CefRequest?, callback: CefCallback?): Boolean {
                callback?.Continue()
                return true
            }

            override fun getResponseHeaders(
                response: CefResponse?,
                responseLength: IntRef?,
                redirectUrl: StringRef?
            ) {
                if (rawBytes == null) {
                    response?.status = 404
                    responseLength?.set(0)
                    return
                }
                response?.status = 200
                response?.mimeType = mime
                responseLength?.set(bytes.size)
            }

            override fun readResponse(
                dataOut: ByteArray?,
                bytesToRead: Int,
                bytesRead: IntRef?,
                callback: CefCallback?
            ): Boolean {
                if (dataOut == null || offset >= bytes.size) {
                    bytesRead?.set(0)
                    return false
                }
                val chunk = minOf(bytesToRead, bytes.size - offset)
                System.arraycopy(bytes, offset, dataOut, 0, chunk)
                offset += chunk
                bytesRead?.set(chunk)
                return true
            }
        }
    }

    private fun guessMimeType(path: String): String = when {
        path.endsWith(".html") -> "text/html"
        path.endsWith(".js") || path.endsWith(".mjs") -> "application/javascript"
        path.endsWith(".css") -> "text/css"
        path.endsWith(".wasm") -> "application/wasm"
        path.endsWith(".svg") -> "image/svg+xml"
        path.endsWith(".png") -> "image/png"
        path.endsWith(".json") -> "application/json"
        path.endsWith(".woff2") -> "font/woff2"
        path.endsWith(".woff") -> "font/woff"
        else -> "application/octet-stream"
    }

    override fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        synchronized(browserLock) {
            try {
                detachRequestHandler?.invoke()
            } catch (error: Exception) {
                log.warn("Failed to remove JCEF request handler during disposal", error)
            } finally {
                detachRequestHandler = null
            }
            jsQuery?.let { runCatching { Disposer.dispose(it) } }
            jsQuery = null
            jcefBrowser?.let { runCatching { Disposer.dispose(it) } }
            jcefBrowser = null
        }
        streamCancels.values.forEach { it.set(true) }
        streamCancels.clear()
        reviewIds.forEach(noteMarkers::removeReview)
        reviewIds.clear()
    }
}
