package dev.revbook.jetbrains

import com.google.gson.Gson
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.codeInsight.daemon.DaemonCodeAnalyzer
import com.intellij.ide.BrowserUtil
import com.intellij.ide.CopyProvider
import com.intellij.ide.CutProvider
import com.intellij.ide.PasteProvider
import com.intellij.ide.ui.LafManagerListener
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.DataContext
import com.intellij.openapi.actionSystem.DataSink
import com.intellij.openapi.actionSystem.PlatformDataKeys
import com.intellij.openapi.actionSystem.UiDataProvider
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.DumbService
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vcs.changes.ChangeListManager
import com.intellij.openapi.vcs.changes.actions.diff.ShowDiffAction
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.ui.JBColor
import com.intellij.ui.JBSplitter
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
import java.awt.datatransfer.DataFlavor
import java.awt.datatransfer.StringSelection
import java.net.URI
import java.nio.file.Path
import java.security.SecureRandom
import java.util.Base64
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

private data class NativeFileRequest(
    val repoRoot: String,
    val relPath: String,
    val line: Int,
    val reviewId: String? = null,
    val repoId: String? = null,
    val rangeLabel: String? = null
)

class RevbookCockpitPanel(
    private val project: Project,
    initialPath: String = "/",
    private val onRouteChanged: ((route: String, reviewId: String?, title: String?) -> Unit)? = null
) : Disposable {
    private val log = Logger.getInstance(RevbookCockpitPanel::class.java)
    private val gson = Gson()
    private val server = RevbookServerService.getInstance(project)
    private val noteMarkers = RevbookReviewNoteMarkers.getInstance(project)
    private val intelligence = RevbookIdeIntelligenceService(project)
    private val streamCancels = ConcurrentHashMap<String, AtomicBoolean>()
    private val reviewIds = ConcurrentHashMap.newKeySet<String>()
    private val watchedDiagnosticFiles = ConcurrentHashMap<String, Pair<String, String>>()
    @Volatile private var currentActiveReviewId: String? = RevbookReviewNoteMarkers.reviewIdFromRoute(initialPath)
    private val contextLock = Any()
    private val browserLock = Any()
    private val pendingContextItems = mutableListOf<Map<String, String>>()
    private val pendingContextForks = mutableListOf<PendingContextFork>()
    private val disposed = AtomicBoolean(false)
    private var detachRequestHandler: (() -> Unit)? = null
    private var jcefBrowser: JBCefBrowser? = null
    private var jsQuery: JBCefJSQuery? = null
    private var jcefComponent: JComponent? = null
    private var nativeDiffHost: RevbookNativeDiffHost? = null
    private var diffSplitter: JBSplitter? = null
    @Volatile private var diffSurfaceMode: String = "web"
    @Volatile private var pendingNativeFile: NativeFileRequest? = null
    @Volatile private var webReady = false
    private var pendingNoteFocus: Map<String, String?>? = null

    @Volatile
    private var currentInitialPath: String = initialPath

    private val executeJs: ((String) -> Unit)?
    private val copyProvider = object : CopyProvider {
        override fun performCopy(dataContext: DataContext) {
            postToWeb(gson.toJson(mapOf("type" to "ide-clipboard-action", "action" to "copy")))
        }
        override fun isCopyEnabled(dataContext: DataContext): Boolean = jcefBrowser != null && !disposed.get()
        override fun isCopyVisible(dataContext: DataContext): Boolean = true
        override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT
    }
    private val cutProvider = object : CutProvider {
        override fun performCut(dataContext: DataContext) {
            postToWeb(gson.toJson(mapOf("type" to "ide-clipboard-action", "action" to "cut")))
        }
        override fun isCutEnabled(dataContext: DataContext): Boolean = jcefBrowser != null && !disposed.get()
        override fun isCutVisible(dataContext: DataContext): Boolean = true
        override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT
    }
    private val pasteProvider = object : PasteProvider {
        override fun performPaste(dataContext: DataContext) {
            ApplicationManager.getApplication().invokeLater {
                if (disposed.get()) return@invokeLater
                val text = runCatching {
                    CopyPasteManager.getInstance().getContents<String>(DataFlavor.stringFlavor).orEmpty()
                }.getOrDefault("")
                postToWeb(
                    gson.toJson(
                        mapOf("type" to "ide-clipboard-action", "action" to "paste", "text" to text)
                    )
                )
            }
        }
        override fun isPastePossible(dataContext: DataContext): Boolean = jcefBrowser != null && !disposed.get()
        override fun isPasteEnabled(dataContext: DataContext): Boolean = jcefBrowser != null && !disposed.get()
        override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT
    }
    private val rootContainer: JPanel = object : JPanel(BorderLayout()), UiDataProvider {
        override fun uiDataSnapshot(sink: DataSink) {
            sink[PlatformDataKeys.COPY_PROVIDER] = copyProvider
            sink[PlatformDataKeys.CUT_PROVIDER] = cutProvider
            sink[PlatformDataKeys.PASTE_PROVIDER] = pasteProvider
        }
    }
    val component: JComponent
        get() = rootContainer

    fun activeReviewId(): String? = currentActiveReviewId
    fun currentRoute(): String = currentInitialPath

    init {
        RevbookReviewNoteMarkers.reviewIdFromRoute(initialPath)?.let {
            reviewIds.add(it)
            noteMarkers.activateReview(it)
        } ?: noteMarkers.activateReview(null)
        val bus = project.messageBus.connect(this)
        bus.subscribe(
            DaemonCodeAnalyzer.DAEMON_EVENT_TOPIC,
            object : DaemonCodeAnalyzer.DaemonListener {
                override fun daemonFinished(fileEditors: Collection<FileEditor>) {
                    if (disposed.get() || watchedDiagnosticFiles.isEmpty()) return
                    val targets = fileEditors
                        .mapNotNull { it.file?.path }
                        .mapNotNull { rawPath ->
                            val norm = com.intellij.openapi.util.io.FileUtil.toSystemIndependentName(rawPath)
                            watchedDiagnosticFiles[norm]
                        }
                        .distinct()
                    if (targets.isEmpty()) return
                    ApplicationManager.getApplication().executeOnPooledThread {
                        targets.forEach { (repoRoot, relPath) -> pushDiagnosticsUpdate(repoRoot, relPath) }
                    }
                }
            }
        )
        bus.subscribe(
            DumbService.DUMB_MODE,
            object : DumbService.DumbModeListener {
                override fun enteredDumbMode() {
                    postIndexingState(true)
                }

                override fun exitDumbMode() {
                    postIndexingState(false)
                    if (disposed.get() || watchedDiagnosticFiles.isEmpty()) return
                    val targets = watchedDiagnosticFiles.values.toList().distinct().take(40)
                    ApplicationManager.getApplication().executeOnPooledThread {
                        targets.forEach { (repoRoot, relPath) -> pushDiagnosticsUpdate(repoRoot, relPath) }
                    }
                }
            }
        )
        val jcefAttempt = runCatching {
            if (!JBCefApp.isSupported()) null else createJcefView()
        }
        jcefAttempt.exceptionOrNull()?.let { err ->
            log.warn("Failed to initialize JCEF browser view", err)
        }
        val pair = jcefAttempt.getOrNull()
        if (pair == null) {
            executeJs = null
            rootContainer.add(
                JLabel(
                    "<html><div style='text-align:center'>The embedded browser (JCEF) is unavailable in this IDE runtime.<br>RevBook needs a JetBrains Runtime (JBR) that ships with JCEF: run Help | Find Action | \"Choose Boot Java Runtime for the IDE\"<br>and pick a JBR with JCEF, then restart the IDE.</div></html>",
                    SwingConstants.CENTER
                ),
                BorderLayout.CENTER
            )
        } else {
            jcefComponent = pair.first
            rootContainer.add(pair.first, BorderLayout.CENTER)
            executeJs = pair.second
        }
    }

    private fun createJcefView(): Pair<JComponent, (String) -> Unit> {
        val jcef = JBCefBrowser.createBuilder()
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
            override fun onBeforeBrowse(
                browser: CefBrowser?,
                frame: CefFrame?,
                request: CefRequest?,
                userGesture: Boolean,
                isRedirect: Boolean
            ): Boolean {
                val targetUrl = request?.url ?: return false
                val allowed = targetUrl.startsWith("http://revbook.local/") ||
                    targetUrl == "about:blank" ||
                    targetUrl.startsWith("data:") ||
                    targetUrl.startsWith("blob:")
                if (!allowed) {
                    log.warn("Blocked unexpected JCEF navigation to: $targetUrl")
                }
                return !allowed
            }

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
                if (!url.startsWith("http://revbook.local/")) return null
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

        jcef.loadURL("http://revbook.local/")

        ApplicationManager.getApplication().messageBus.connect(this).subscribe(
            LafManagerListener.TOPIC,
            LafManagerListener {
                postToWeb(gson.toJson(mapOf("type" to "theme", "theme" to currentIdeTheme())))
            }
        )

        return jcef.component to { js ->
            synchronized(browserLock) {
                if (!disposed.get()) {
                    jcef.cefBrowser.executeJavaScript(js, "http://revbook.local/", 0)
                }
            }
        }
    }

    private fun currentIdeTheme(): String = if (JBColor.isBright()) "light" else "dark"

    fun navigate(path: String) {
        currentInitialPath = path
        val reviewId = RevbookReviewNoteMarkers.reviewIdFromRoute(path)
        currentActiveReviewId = reviewId
        if (reviewId == null) {
            noteMarkers.activateReview(null)
            setDiffSurface("web")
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

    private fun postIndexingState(indexing: Boolean) {
        if (disposed.get()) return
        postToWeb(gson.toJson(mapOf("type" to "ide-indexing-changed", "indexing" to indexing)))
    }

    private fun handleWebMessage(rawJson: String) {
        if (disposed.get()) return
        val currentUrl = jcefBrowser?.cefBrowser?.url
        if (currentUrl != null && !currentUrl.startsWith("http://revbook.local/")) {
            log.warn("Ignoring JCEF bridge message from unexpected origin: $currentUrl")
            return
        }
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
                postIndexingState(DumbService.isDumb(project))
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
                streamCancels.put(id, cancelled)?.set(true)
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
                        streamCancels.remove(id, cancelled)
                    }
                }
            }

            "sse-post-start" -> {
                val id = msg.get("id")?.asString ?: return
                val url = msg.get("url")?.asString ?: return
                val body = msg.get("body")?.takeIf { !it.isJsonNull }?.asString ?: "{}"
                val cancelled = AtomicBoolean(false)
                streamCancels.put(id, cancelled)?.set(true)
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
                        streamCancels.remove(id, cancelled)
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
                val column = runCatching { msg.get("column")?.asInt }.getOrNull() ?: 1
                openWorkspaceFile(repoRoot, relPath, line, column)
            }

            "open-abs-file" -> {
                val absPath = msg.get("absPath")?.asString ?: return
                val line = runCatching { msg.get("line")?.asInt }.getOrNull() ?: 1
                val column = runCatching { msg.get("column")?.asInt }.getOrNull() ?: 1
                openAbsoluteFileIfProjectOrLibrary(absPath, line, column)
            }

            "ide-intel-request" -> {
                val id = msg.get("id")?.asString ?: return
                val method = msg.get("method")?.asString ?: return
                val paramsObj = msg.getAsJsonObject("params")
                val paramsMap = mutableMapOf<String, Any?>()
                paramsObj?.entrySet()?.forEach { (k, v) ->
                    paramsMap[k] = when {
                        v.isJsonNull -> null
                        v.isJsonPrimitive && v.asJsonPrimitive.isNumber -> v.asNumber
                        v.isJsonPrimitive && v.asJsonPrimitive.isBoolean -> v.asBoolean
                        v.isJsonPrimitive -> v.asString
                        else -> v.toString()
                    }
                }
                if (method == "diagnostics") {
                    val repoRoot = paramsMap["repoRoot"] as? String
                    val relPath = paramsMap["relPath"] as? String
                    if (!repoRoot.isNullOrBlank() && !relPath.isNullOrBlank()) {
                        val resolved = RevbookReviewNoteMarkers.resolveExistingRepoPath(
                            repoRoot,
                            relPath,
                            server.allowedRepoRoots()
                        )
                        if (resolved != null) {
                            if (watchedDiagnosticFiles.size >= 120) {
                                watchedDiagnosticFiles.keys.firstOrNull()?.let { watchedDiagnosticFiles.remove(it) }
                            }
                            val norm = com.intellij.openapi.util.io.FileUtil.toSystemIndependentName(resolved.toString())
                            watchedDiagnosticFiles[norm] = repoRoot to relPath
                        }
                    }
                }
                ApplicationManager.getApplication().executeOnPooledThread {
                    val responseMap = try {
                        val payload = intelligence.handle(method, paramsMap)
                        mapOf(
                            "type" to "ide-intel-response",
                            "id" to id,
                            "ok" to true,
                            "payload" to payload
                        )
                    } catch (t: com.intellij.openapi.project.IndexNotReadyException) {
                        // Indexing started between the DumbService check and the read action.
                        mapOf(
                            "type" to "ide-intel-response",
                            "id" to id,
                            "ok" to true,
                            "payload" to mapOf("indexing" to true)
                        )
                    } catch (t: Throwable) {
                        log.debug("IDE intelligence request '$method' failed", t)
                        mapOf(
                            "type" to "ide-intel-response",
                            "id" to id,
                            "ok" to false,
                            "error" to (t.message ?: t.toString())
                        )
                    }
                    postToWeb(gson.toJson(responseMap))
                }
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

            "open-external-url" -> {
                val url = msg.get("url")?.asString?.trim() ?: return
                if (url.startsWith("https://") || url.startsWith("http://")) {
                    ApplicationManager.getApplication().invokeLater {
                        BrowserUtil.browse(url)
                    }
                }
            }

            "set-diff-surface" -> {
                val mode = msg.get("mode")?.asString ?: return
                if (mode == "web" || mode == "native") setDiffSurface(mode)
            }

            "native-diff-open-file" -> {
                val repoRoot = msg.get("repoRoot")?.asString ?: return
                val relPath = msg.get("relPath")?.asString ?: return
                val line = runCatching { msg.get("line")?.asInt }.getOrNull() ?: 1
                val reviewId = msg.get("reviewId")?.takeIf { !it.isJsonNull }?.asString
                val repoId = msg.get("repoId")?.takeIf { !it.isJsonNull }?.asString
                val rangeLabel = msg.get("rangeLabel")?.takeIf { !it.isJsonNull }?.asString
                val req = NativeFileRequest(repoRoot, relPath, line, reviewId, repoId, rangeLabel)
                pendingNativeFile = req
                ApplicationManager.getApplication().invokeLater {
                    if (disposed.get() || project.isDisposed) return@invokeLater
                    ensureNativeDiffHost()?.showFile(
                        req.repoRoot,
                        req.relPath,
                        req.line,
                        req.reviewId,
                        req.repoId,
                        req.rangeLabel
                    )
                }
            }

            "native-diff-walkthrough" -> {
                val repoRoot = msg.get("repoRoot")?.asString
                val relPath = msg.get("relPath")?.asString
                val activeStepId = msg.get("activeStepId")?.takeIf { !it.isJsonNull }?.asString
                val stepsArr = msg.getAsJsonArray("steps")
                val parsedSteps = if (repoRoot == null || relPath == null || stepsArr == null || stepsArr.size() == 0) {
                    null
                } else {
                    stepsArr.mapNotNull { el ->
                        if (!el.isJsonObject) return@mapNotNull null
                        val obj = el.asJsonObject
                        val id = obj.get("id")?.asString ?: return@mapNotNull null
                        val index = runCatching { obj.get("index")?.asInt }.getOrNull() ?: 0
                        val startLine = runCatching { obj.get("startLine")?.asInt }.getOrNull() ?: 1
                        val endLine = runCatching { obj.get("endLine")?.asInt }.getOrNull() ?: startLine
                        val title = obj.get("title")?.asString.orEmpty()
                        NativeWalkthroughStep(id, index, startLine, endLine, title)
                    }
                }
                ApplicationManager.getApplication().invokeLater {
                    if (disposed.get() || project.isDisposed) return@invokeLater
                    if (repoRoot == null || relPath == null || parsedSteps == null) {
                        nativeDiffHost?.clearWalkthrough()
                    } else {
                        ensureNativeDiffHost()?.updateWalkthrough(repoRoot, relPath, activeStepId, parsedSteps)
                    }
                }
            }

            "review-progress" -> {
                val reviewed = runCatching { msg.get("reviewed")?.asInt }.getOrNull() ?: 0
                val total = runCatching { msg.get("total")?.asInt }.getOrNull() ?: 0
                val reviewId = msg.get("reviewId")?.asString ?: ""
                server.notifyReviewProgress(reviewed, total, reviewId)
            }

            "open-route" -> {
                val path = msg.get("path")?.takeIf { it.isJsonPrimitive }?.asString ?: return
                val title = msg.get("title")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString
                if (path.startsWith("/")) {
                    RevbookCockpitEditorProvider.openOrNavigate(project, path, title = title)
                }
            }

            "route-changed" -> {
                val path = msg.get("path")?.takeIf { it.isJsonPrimitive }?.asString ?: return
                if (!path.startsWith("/")) return
                val reviewId = msg.get("reviewId")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString
                val title = msg.get("title")?.takeIf { !it.isJsonNull && it.isJsonPrimitive }?.asString
                currentInitialPath = path
                currentActiveReviewId = reviewId
                if (reviewId != null) reviewIds.add(reviewId)
                onRouteChanged?.invoke(path, reviewId, title)
                ApplicationManager.getApplication().invokeLater {
                    if (project.isDisposed) return@invokeLater
                    val selected = FileEditorManager.getInstance(project).selectedEditors
                        .filterIsInstance<RevbookCockpitFileEditor>()
                        .any { it.panel === this }
                    if (selected) {
                        noteMarkers.activateReview(reviewId)
                    }
                    RevbookTabStateService.syncFromOpenEditors(project)
                }
            }

            "clipboard-write" -> {
                val id = msg.get("id")?.takeIf { it.isJsonPrimitive }?.asString ?: return
                val text = msg.get("text")?.takeIf { it.isJsonPrimitive }?.asString ?: ""
                ApplicationManager.getApplication().invokeLater {
                    if (disposed.get()) return@invokeLater
                    val result = runCatching {
                        CopyPasteManager.getInstance().setContents(StringSelection(text))
                    }
                    postToWeb(
                        gson.toJson(
                            if (result.isSuccess) {
                                mapOf("type" to "clipboard-response", "id" to id, "ok" to true)
                            } else {
                                mapOf(
                                    "type" to "clipboard-response",
                                    "id" to id,
                                    "ok" to false,
                                    "error" to (result.exceptionOrNull()?.message ?: "Clipboard write failed")
                                )
                            }
                        )
                    )
                }
            }

            "clipboard-read" -> {
                val id = msg.get("id")?.takeIf { it.isJsonPrimitive }?.asString ?: return
                ApplicationManager.getApplication().invokeLater {
                    if (disposed.get()) return@invokeLater
                    val result = runCatching {
                        CopyPasteManager.getInstance().getContents<String>(DataFlavor.stringFlavor).orEmpty()
                    }
                    postToWeb(
                        gson.toJson(
                            if (result.isSuccess) {
                                mapOf(
                                    "type" to "clipboard-response",
                                    "id" to id,
                                    "ok" to true,
                                    "text" to result.getOrDefault("")
                                )
                            } else {
                                mapOf(
                                    "type" to "clipboard-response",
                                    "id" to id,
                                    "ok" to false,
                                    "error" to (result.exceptionOrNull()?.message ?: "Clipboard read failed")
                                )
                            }
                        )
                    )
                }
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
                    RevbookReviewNoteMarker(
                        noteId, hunkId, contentHash, repoRoot, relPath, lineStart, body, severity, changed
                    )
                }.orEmpty()
                reviewIds.add(reviewId)
                noteMarkers.updateReviewNotes(reviewId, markers)
            }
        }
    }

    private fun ensureNativeDiffHost(): RevbookNativeDiffHost? {
        if (disposed.get()) return null
        val existing = nativeDiffHost
        if (existing != null) return existing
        val created = RevbookNativeDiffHost(
            project = project,
            parentDisposable = this,
            onWalkthroughStepClicked = { stepId ->
                postToWeb(gson.toJson(mapOf("type" to "native-walkthrough-step", "stepId" to stepId)))
            },
            onCaretLineChanged = { repoRoot, relPath, line ->
                postToWeb(
                    gson.toJson(
                        mapOf(
                            "type" to "native-caret-changed",
                            "repoRoot" to repoRoot,
                            "relPath" to relPath,
                            "line" to line
                        )
                    )
                )
            }
        )
        nativeDiffHost = created
        return created
    }

    private fun setDiffSurface(mode: String) {
        if (diffSurfaceMode == mode) return
        diffSurfaceMode = mode
        ApplicationManager.getApplication().invokeLater {
            if (disposed.get() || project.isDisposed) return@invokeLater
            val webComp = jcefComponent ?: return@invokeLater
            rootContainer.removeAll()
            if (mode == "native") {
                val host = ensureNativeDiffHost()
                if (host != null) {
                    val splitter = diffSplitter ?: JBSplitter(false, 0.36f).also {
                        it.setHonorComponentsMinimumSize(false)
                        diffSplitter = it
                    }
                    splitter.firstComponent = webComp
                    splitter.secondComponent = host.component
                    rootContainer.add(splitter, BorderLayout.CENTER)
                    pendingNativeFile?.let { req ->
                        host.showFile(req.repoRoot, req.relPath, req.line, req.reviewId, req.repoId, req.rangeLabel)
                    }
                } else {
                    rootContainer.add(webComp, BorderLayout.CENTER)
                }
            } else {
                diffSplitter?.firstComponent = null
                diffSplitter?.secondComponent = null
                rootContainer.add(webComp, BorderLayout.CENTER)
            }
            rootContainer.revalidate()
            rootContainer.repaint()
        }
    }

    fun dispatchNativeEditorAction(
        action: String,
        absPath: String,
        startLine: Int,
        endLine: Int,
        selectedText: String
    ) {
        postToWeb(
            gson.toJson(
                mapOf(
                    "type" to "native-editor-action",
                    "action" to action,
                    "absPath" to absPath,
                    "startLine" to startLine,
                    "endLine" to endLine,
                    "selectedText" to selectedText
                )
            )
        )
    }

    fun focusNote(noteId: String, hunkId: String?, contentHash: String?) {
        val reviewId = RevbookReviewNoteMarkers.reviewIdFromRoute(currentInitialPath) ?: return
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

    private fun openWorkspaceFile(repoRoot: String, relPath: String, line: Int, column: Int = 1) {
        val absPath = RevbookReviewNoteMarkers.resolveExistingRepoPath(
            repoRoot,
            relPath,
            RevbookServerService.getInstance(project).allowedRepoRoots()
        ) ?: run {
            log.warn("Refusing to open path outside repository root: $relPath")
            return
        }
        withVirtualFile(absPath, "open") { vFile ->
            OpenFileDescriptor(project, vFile, maxOf(0, line - 1), maxOf(0, column - 1)).navigate(true)
        }
    }

    /** Resolves [absPath] on a pooled thread (VFS refresh must not run on the EDT), then runs [block] on the EDT. */
    private fun withVirtualFile(absPath: Path, purpose: String, block: (VirtualFile) -> Unit) {
        ApplicationManager.getApplication().executeOnPooledThread {
            if (disposed.get() || project.isDisposed) return@executeOnPooledThread
            val vFile = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(absPath)
            if (vFile == null) {
                log.warn("Could not find file for $purpose: $absPath")
                return@executeOnPooledThread
            }
            ApplicationManager.getApplication().invokeLater {
                if (disposed.get() || project.isDisposed || !vFile.isValid) return@invokeLater
                block(vFile)
            }
        }
    }

    /** Resolves local paths plus `jar://` / `jrt://` library sources (`...!/...` paths). */
    private fun findVirtualFileByAbsolutePath(absPath: String): VirtualFile? {
        LocalFileSystem.getInstance().findFileByPath(absPath)?.let { return it }
        if (!absPath.contains("!/")) return null
        val manager = com.intellij.openapi.vfs.VirtualFileManager.getInstance()
        return manager.findFileByUrl("jar://$absPath") ?: manager.findFileByUrl("jrt://$absPath")
    }

    private fun openAbsoluteFileIfProjectOrLibrary(absPath: String, line: Int, column: Int = 1) {
        val vFile = findVirtualFileByAbsolutePath(absPath) ?: run {
            log.warn("Could not find file for navigation: $absPath")
            return
        }
        if (!intelligence.isSafeOpenableFile(vFile)) {
            log.warn("Refusing to open path outside project/libraries: $absPath")
            return
        }
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed || !vFile.isValid) return@invokeLater
            OpenFileDescriptor(project, vFile, maxOf(0, line - 1), maxOf(0, column - 1)).navigate(true)
        }
    }

    private fun invokeCodeAction(
        repoRoot: String,
        relPath: String,
        line: Int,
        action: String,
        symbolName: String?
    ) {
        val absPath = RevbookReviewNoteMarkers.resolveExistingRepoPath(
            repoRoot,
            relPath,
            RevbookServerService.getInstance(project).allowedRepoRoots()
        ) ?: run {
            log.warn("Refusing to run code action outside repository root: $relPath")
            return
        }
        withVirtualFile(absPath, "IDE code action") { vFile ->
            val descriptor = OpenFileDescriptor(project, vFile, maxOf(0, line - 1), 0)
            val editor = FileEditorManager.getInstance(project)
                .openEditor(descriptor, true)
                .filterIsInstance<TextEditor>()
                .firstOrNull()
                ?.editor
                ?: return@withVirtualFile
            val document = editor.document
            if (document.lineCount == 0) return@withVirtualFile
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
                return@withVirtualFile
            }
            ActionManager.getInstance().tryToExecute(
                ideAction,
                null,
                editor.contentComponent,
                "RevBook",
                true
            )
        }
    }

    private fun openNativeDiff(repoRoot: String, relPath: String) {
        val absPath = RevbookReviewNoteMarkers.resolveExistingRepoPath(
            repoRoot,
            relPath,
            RevbookServerService.getInstance(project).allowedRepoRoots()
        ) ?: run {
            log.warn("Refusing to open diff outside repository root: $relPath")
            return
        }
        withVirtualFile(absPath, "native diff") { vFile ->
            val change = ChangeListManager.getInstance(project).getChange(vFile)
            if (change != null) {
                ShowDiffAction.showDiffForChange(project, listOf(change))
            } else {
                OpenFileDescriptor(project, vFile, 0, 0).navigate(true)
            }
        }
    }

    private fun createStaticResourceHandler(url: String, bridgeCallJs: String): CefResourceHandler {
        val resourcePath = normalizeStaticResourcePath(url)
        val loader = RevbookCockpitPanel::class.java.classLoader
        val primaryBytes = resourcePath?.let { path ->
            loader.getResourceAsStream(path)?.use { it.readBytes() }
        }
        val isExtensionlessRoute = resourcePath != null &&
            !resourcePath.substringAfterLast('/').contains('.')
        val effectiveResource = when {
            primaryBytes != null -> resourcePath
            isExtensionlessRoute -> "web/index.html"
            else -> null
        }
        val rawBytes = when {
            primaryBytes != null -> primaryBytes
            effectiveResource == "web/index.html" ->
                loader.getResourceAsStream("web/index.html")?.use { it.readBytes() }
            else -> null
        }

        var responseCsp: String? = null
        val bytes = if (rawBytes == null || effectiveResource == null) {
            ByteArray(0)
        } else if (effectiveResource == "web/index.html") {
            val nonceBytes = ByteArray(16).also(SECURE_RANDOM::nextBytes)
            val nonce = Base64.getEncoder().encodeToString(nonceBytes)
            val csp = "default-src 'none'; script-src 'self' 'nonce-$nonce' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; frame-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none';"
            responseCsp = csp
            val html = String(rawBytes, Charsets.UTF_8)
            val safeLiteral = gson.toJson(currentInitialPath).replace("<", "\\u003c")
            val themeLiteral = gson.toJson(currentIdeTheme()).replace("<", "\\u003c")
            val inject = """
                <meta http-equiv="Content-Security-Policy" content="$csp">
                <script nonce="$nonce">
                  window.__REVBOOK_INITIAL_PATH__ = $safeLiteral;
                  window.__REVBOOK_INITIAL_THEME__ = $themeLiteral;
                  window.__REVBOOK_JETBRAINS_POST__ = function(msg) {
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

        val mime = effectiveResource?.let(::guessMimeType) ?: "application/octet-stream"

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
                responseCsp?.let { csp ->
                    response?.setHeaderByName("Content-Security-Policy", csp, true)
                }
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

    private fun pushDiagnosticsUpdate(repoRoot: String, relPath: String) {
        if (disposed.get() || project.isDisposed) return
        val payload = runCatchingIde { intelligence.diagnostics(repoRoot, relPath) }.getOrNull() ?: return
        postToWeb(
            gson.toJson(
                mapOf(
                    "type" to "ide-diagnostics-changed",
                    "repoRoot" to repoRoot,
                    "relPath" to relPath,
                    "diagnostics" to (payload["diagnostics"] ?: emptyList<Map<String, Any?>>()),
                    "indexing" to (payload["indexing"] ?: false)
                )
            )
        )
    }

    override fun dispose() {
        if (!disposed.compareAndSet(false, true)) return
        watchedDiagnosticFiles.clear()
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
        diffSplitter = null
        nativeDiffHost?.let { runCatching { Disposer.dispose(it) } }
        nativeDiffHost = null
        streamCancels.values.forEach { it.set(true) }
        streamCancels.clear()
        reviewIds.forEach(noteMarkers::removeReview)
        reviewIds.clear()
    }

    companion object {
        private val SECURE_RANDOM = SecureRandom()

        /** Normalizes a JCEF `http://revbook.local/` resource URL to a safe classpath path under `web/`. */
        internal fun normalizeStaticResourcePath(url: String): String? {
            if (url.contains('\u0000') || url.contains('\\')) return null
            val rawPath = runCatching { URI.create(url).rawPath }.getOrNull() ?: return null
            if (rawPath.contains('\u0000') || rawPath.contains('\\')) return null
            val decoded = runCatching { java.net.URLDecoder.decode(rawPath, Charsets.UTF_8) }.getOrNull()
                ?: return null
            if (decoded.contains('\u0000') || decoded.contains('\\')) return null
            val segments = decoded.split('/').filter { it.isNotEmpty() && it != "." }
            if (segments.any { it == ".." }) return null
            val relPath = if (segments.isEmpty()) "index.html" else segments.joinToString("/")
            return if (relPath.startsWith("r/")) "web/index.html" else "web/$relPath"
        }
    }
}
