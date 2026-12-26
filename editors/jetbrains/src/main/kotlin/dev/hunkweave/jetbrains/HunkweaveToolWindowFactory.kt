package dev.hunkweave.jetbrains

import com.google.gson.Gson
import com.google.gson.JsonParser
import com.google.gson.reflect.TypeToken
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.ide.CopyPasteManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.CollectionListModel
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBList
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.content.ContentFactory
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.FlowLayout
import java.awt.Font
import java.awt.GridLayout
import java.awt.datatransfer.StringSelection
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import java.net.URLEncoder
import javax.swing.JButton
import javax.swing.JPanel
import javax.swing.JTextArea

data class RecentReviewItem(
    val id: String = "",
    val title: String = "",
    val strategy: String = "",
    val reviewed: Int? = null,
    val total: Int? = null,
    val open: Boolean = false
) {
    override fun toString(): String {
        val label = title.ifBlank { id }
        val progress = if (total != null && total > 0) "${reviewed ?: 0}/$total hunks" else strategy
        return if (open) "$label ($progress · active)" else "$label ($progress)"
    }
}

class HunkweaveToolWindowFactory : ToolWindowFactory, DumbAware {
    companion object {
        private val gson = Gson()

        fun reviewStagedChanges(project: Project) {
            startProjectReview(
                project,
                mapOf("kind" to "uncommitted", "part" to "staged", "untracked" to false)
            )
        }

        private fun startProjectReview(project: Project, scope: Map<String, Any>) {
            val roots = HunkweaveServerService.getInstance(project).reviewRoots()
            if (roots.isEmpty()) {
                HunkweaveCockpitEditorProvider.openOrNavigate(project, "/")
                return
            }
            ApplicationManager.getApplication().executeOnPooledThread {
                runCatching {
                    val server = HunkweaveServerService.getInstance(project)
                    val repos = roots.map { root -> mapOf("path" to root, "scope" to scope) }
                    launchWithPreview(project, server, repos, emptyList())
                }.onFailure { showError(project, it) }
            }
        }

        private fun startPrReview(project: Project, prTarget: String) {
            ApplicationManager.getApplication().executeOnPooledThread {
                runCatching {
                    val server = HunkweaveServerService.getInstance(project)
                    val lookupRes = server.apiRequest(
                        "/api/prs/lookup",
                        "POST",
                        gson.toJson(mapOf("pr" to prTarget, "repo_path" to (HunkweaveServerService.getInstance(project).reviewRoots().firstOrNull() ?: project.basePath)))
                    )
                    if (!lookupRes.ok) error(extractError(lookupRes.bodyText, lookupRes.status))
                    val url = JsonParser.parseString(lookupRes.bodyText).asJsonObject.get("url").asString
                    launchWithPreview(project, server, emptyList(), listOf(url))
                }.onFailure { showError(project, it) }
            }
        }

        private fun launchWithPreview(
            project: Project,
            server: HunkweaveServerService,
            repos: List<Map<String, Any>>,
            prs: List<String>
        ) {
            val configured = HunkweaveSettings.getInstance().state.defaultStrategy
            val ctxRes = server.apiRequest("/api/start/context")
            var strategy = if (configured != "default") configured else "digest-ai"
            var provider: String? = null
            var model: String? = null
            if (ctxRes.ok) {
                val defaults = JsonParser.parseString(ctxRes.bodyText).asJsonObject.getAsJsonObject("defaults")
                if (configured == "default" && defaults.has("strategy")) {
                    strategy = defaults.get("strategy").asString
                }
                if (strategy != "none") {
                    provider = defaults.get("provider")?.takeIf { !it.isJsonNull }?.asString
                    model = defaults.get("model")?.takeIf { !it.isJsonNull }?.asString
                }
            }

            val previewRes = server.apiRequest(
                "/api/start/preview",
                "POST",
                gson.toJson(
                    mapOf(
                        "repos" to repos,
                        "prs" to prs,
                        "spec_paths" to emptyList<String>(),
                        "exclude_globs" to emptyList<String>()
                    )
                )
            )
            if (!previewRes.ok) error(extractError(previewRes.bodyText, previewRes.status))
            val fingerprint = JsonParser.parseString(previewRes.bodyText).asJsonObject.get("fingerprint").asString

            val startRes = server.apiRequest(
                "/api/start",
                "POST",
                gson.toJson(
                    mapOf(
                        "repos" to repos,
                        "prs" to prs,
                        "spec_paths" to emptyList<String>(),
                        "intent" to null,
                        "strategy" to strategy,
                        "provider" to provider,
                        "model" to model,
                        "exclude_globs" to emptyList<String>(),
                        "group_id" to null,
                        "fingerprint" to fingerprint
                    )
                )
            )
            if (!startRes.ok) error(extractError(startRes.bodyText, startRes.status))
            val reviewId = JsonParser.parseString(startRes.bodyText).asJsonObject.get("review_id").asString
            server.notifyReviewsChanged()
            val encoded = URLEncoder.encode(reviewId, Charsets.UTF_8).replace("+", "%20")
            HunkweaveCockpitEditorProvider.openOrNavigate(project, "/r/$encoded")
        }

        private fun extractError(bodyText: String, status: Int): String =
            runCatching { JsonParser.parseString(bodyText).asJsonObject.get("error")?.asString }
                .getOrNull() ?: bodyText.trim().ifEmpty { "HTTP $status" }

        private fun showError(project: Project, err: Throwable) {
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                Messages.showErrorDialog(project, err.message ?: err.toString(), "Hunkweave Error")
            }
        }
    }

    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val server = HunkweaveServerService.getInstance(project)
        val root = JPanel(BorderLayout(0, JBUI.scale(8))).apply {
            border = JBUI.Borders.empty(10)
        }

        val actionsPanel = JPanel(GridLayout(0, 1, 0, JBUI.scale(6))).apply {
            add(JButton("Open Start Screen").apply {
                addActionListener { HunkweaveCockpitEditorProvider.openOrNavigate(project, "/") }
            })
            add(JButton("Review Working Tree").apply {
                addActionListener {
                    startProjectReview(project, mapOf("kind" to "uncommitted", "part" to "all", "untracked" to true))
                }
            })
            add(JButton("Review Staged Changes").apply {
                addActionListener {
                    startProjectReview(project, mapOf("kind" to "uncommitted", "part" to "staged", "untracked" to false))
                }
            })
            add(JButton("Review Branch Range...").apply {
                addActionListener {
                    val range = Messages.showInputDialog(
                        project,
                        "Enter a Git range to review:",
                        "Hunkweave: Branch Range",
                        null,
                        "main..HEAD",
                        null
                    )?.trim()
                    if (!range.isNullOrEmpty()) {
                        startProjectReview(project, mapOf("kind" to "custom", "range" to range, "include_uncommitted" to false))
                    }
                }
            })
            add(JButton("Review Pull Request...").apply {
                addActionListener {
                    val pr = Messages.showInputDialog(
                        project,
                        "Enter a GitHub PR / GitLab MR URL or PR number (e.g. 42):",
                        "Hunkweave: Pull Request",
                        null
                    )?.trim()
                    if (!pr.isNullOrEmpty()) {
                        startPrReview(project, pr)
                    }
                }
            })
        }

        val recentModel = CollectionListModel<RecentReviewItem>()
        val recentList = JBList(recentModel).apply {
            emptyText.text = "Open Cockpit or Start a review to see sessions"
            addMouseListener(object : MouseAdapter() {
                override fun mouseClicked(e: MouseEvent) {
                    if (e.clickCount >= 2) {
                        val selected = selectedValue ?: return
                        val encoded = URLEncoder.encode(selected.id, Charsets.UTF_8).replace("+", "%20")
                        HunkweaveCockpitEditorProvider.openOrNavigate(project, "/r/$encoded")
                    }
                }
            })
        }

        val statusLabel = JBLabel(serverStatusText(server.status))
        val refreshRecent = {
            if (server.status is ServerStatus.Running) {
                ApplicationManager.getApplication().executeOnPooledThread {
                    runCatching {
                        val res = server.apiRequest("/api/recent")
                        if (res.ok) {
                            val type = object : TypeToken<List<RecentReviewItem>>() {}.type
                            val items: List<RecentReviewItem> =
                                gson.fromJson<List<RecentReviewItem>>(res.bodyText, type).orEmpty()
                            ApplicationManager.getApplication().invokeLater {
                                if (!project.isDisposed) recentModel.replaceAll(items)
                            }
                        }
                    }
                }
            } else {
                ApplicationManager.getApplication().invokeLater {
                    if (!project.isDisposed) recentModel.removeAll()
                }
            }
        }

        val logsArea = JTextArea(server.getLogs()).apply {
            isEditable = false
            font = Font(Font.MONOSPACED, Font.PLAIN, font.size)
            lineWrap = false
        }
        val logListener: (String) -> Unit = { line ->
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                if (logsArea.text.isNotEmpty()) logsArea.append("\n")
                logsArea.append(line)
                logsArea.caretPosition = logsArea.document.length
            }
        }
        server.addLogListener(logListener)
        Disposer.register(toolWindow.disposable) {
            server.removeLogListener(logListener)
        }

        val logsPanel = JPanel(BorderLayout(0, JBUI.scale(6))).apply {
            border = JBUI.Borders.empty(8)
            add(JBScrollPane(logsArea), BorderLayout.CENTER)
            add(
                JPanel(FlowLayout(FlowLayout.RIGHT, JBUI.scale(6), 0)).apply {
                    add(JButton("Copy").apply {
                        addActionListener {
                            CopyPasteManager.getInstance().setContents(StringSelection(logsArea.text))
                        }
                    })
                    add(JButton("Clear").apply {
                        addActionListener {
                            server.clearLogs()
                            logsArea.text = ""
                        }
                    })
                },
                BorderLayout.SOUTH
            )
        }
        val reviewsContent = ContentFactory.getInstance().createContent(root, "Reviews", false)
        val logsContent = ContentFactory.getInstance().createContent(logsPanel, "Logs", false)

        val footer = JPanel(BorderLayout(JBUI.scale(6), JBUI.scale(6))).apply {
            add(statusLabel, BorderLayout.CENTER)
            val btns = JPanel(GridLayout(3, 2, JBUI.scale(4), JBUI.scale(4))).apply {
                add(JButton("Refresh").apply { addActionListener { refreshRecent() } })
                add(JButton("Start").apply {
                    addActionListener {
                        ApplicationManager.getApplication().executeOnPooledThread {
                            runCatching { server.start() }
                                .onFailure { showError(project, it) }
                        }
                    }
                })
                add(JButton("Stop").apply {
                    addActionListener {
                        ApplicationManager.getApplication().executeOnPooledThread {
                            runCatching { server.stop() }
                                .onFailure { showError(project, it) }
                        }
                    }
                })
                add(JButton("Restart").apply {
                    addActionListener {
                        ApplicationManager.getApplication().executeOnPooledThread {
                            runCatching { server.restart() }
                                .onFailure { showError(project, it) }
                        }
                    }
                })
                add(JButton("Check Updates").apply {
                    addActionListener {
                        ApplicationManager.getApplication().executeOnPooledThread {
                            runCatching { server.checkForCliUpdates() }
                                .onSuccess { result ->
                                    ApplicationManager.getApplication().invokeLater {
                                        if (project.isDisposed) return@invokeLater
                                        if (!result.update_available) {
                                            val version = result.current_version.ifBlank { "unknown" }
                                            Messages.showInfoMessage(
                                                project,
                                                "Hunkweave CLI is up to date (v$version).",
                                                "Hunkweave CLI Updates"
                                            )
                                            return@invokeLater
                                        }
                                        val choice = Messages.showYesNoDialog(
                                            project,
                                            "A newer Hunkweave CLI is available: v${result.latest_version} " +
                                                "(current: v${result.current_version}).\n\nUpgrade now?",
                                            "Hunkweave CLI Update Available",
                                            "Upgrade",
                                            "Later",
                                            Messages.getQuestionIcon()
                                        )
                                        if (choice == Messages.YES) {
                                            val wasRunning = server.status is ServerStatus.Running
                                            ApplicationManager.getApplication().executeOnPooledThread {
                                                // Stop running sidecar first so Windows does not lock the .exe during upgrade.
                                                if (wasRunning) {
                                                    runCatching { server.stop() }
                                                }
                                                runCatching { server.upgradeCli() }
                                                    .onSuccess { upgraded ->
                                                        if (wasRunning) {
                                                            runCatching { server.restart() }
                                                        }
                                                        ApplicationManager.getApplication().invokeLater {
                                                            if (project.isDisposed) return@invokeLater
                                                            Messages.showInfoMessage(
                                                                project,
                                                                upgraded.message.ifBlank {
                                                                    "Upgraded Hunkweave CLI to v${upgraded.latest_version}."
                                                                },
                                                                "Hunkweave CLI Upgraded"
                                                            )
                                                        }
                                                    }
                                                    .onFailure { err ->
                                                        if (wasRunning) {
                                                            runCatching { server.restart() }
                                                        }
                                                        showError(project, err)
                                                    }
                                            }
                                        }
                                    }
                                }
                                .onFailure { showError(project, it) }
                        }
                    }
                })
                add(JButton("Show Logs").apply {
                    addActionListener {
                        toolWindow.contentManager.setSelectedContent(logsContent)
                    }
                })
            }
            add(btns, BorderLayout.SOUTH)
        }

        val statusListener: (ServerStatus) -> Unit = { next ->
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                statusLabel.text = serverStatusText(next)
            }
            refreshRecent()
        }
        val refreshListener: () -> Unit = { refreshRecent() }
        server.addStatusListener(statusListener)
        server.addReviewRefreshListener(refreshListener)
        Disposer.register(toolWindow.disposable) {
            server.removeStatusListener(statusListener)
            server.removeReviewRefreshListener(refreshListener)
        }

        root.add(actionsPanel, BorderLayout.NORTH)
        root.add(JBScrollPane(recentList), BorderLayout.CENTER)
        root.add(footer, BorderLayout.SOUTH)

        toolWindow.contentManager.addContent(reviewsContent)
        toolWindow.contentManager.addContent(logsContent)
    }

    private fun serverStatusText(next: ServerStatus): String = when (next) {
        is ServerStatus.Running -> "Server: v${next.handshake.server_version} (:${next.handshake.port})"
        is ServerStatus.Starting -> "Server: Starting..."
        is ServerStatus.Stopped -> next.error?.let { "Server: Error ($it)" } ?: "Server: Stopped"
    }
}
