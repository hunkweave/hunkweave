package dev.hunkweave.jetbrains

import com.google.gson.Gson
import com.google.gson.JsonParser
import com.google.gson.reflect.TypeToken
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.CollectionListModel
import com.intellij.ui.components.JBLabel
import com.intellij.ui.components.JBList
import com.intellij.ui.components.JBScrollPane
import com.intellij.ui.content.ContentFactory
import com.intellij.util.ui.JBUI
import java.awt.BorderLayout
import java.awt.GridLayout
import java.awt.event.MouseAdapter
import java.awt.event.MouseEvent
import java.net.URLEncoder
import javax.swing.JButton
import javax.swing.JPanel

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
    private val gson = Gson()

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

        val statusLabel = JBLabel("Server: Stopped")
        val refreshRecent = {
            if (server.status is ServerStatus.Running) {
                ApplicationManager.getApplication().executeOnPooledThread {
                    runCatching {
                        val res = server.apiRequest("/api/recent")
                        if (res.ok) {
                            val type = object : TypeToken<List<RecentReviewItem>>() {}.type
                            val items: List<RecentReviewItem> = gson.fromJson(res.bodyText, type)
                            ApplicationManager.getApplication().invokeLater {
                                recentModel.replaceAll(items)
                            }
                        }
                    }
                }
            }
        }

        val footer = JPanel(BorderLayout(JBUI.scale(6), JBUI.scale(6))).apply {
            add(statusLabel, BorderLayout.CENTER)
            val btns = JPanel(GridLayout(1, 2, JBUI.scale(4), 0)).apply {
                add(JButton("Refresh").apply { addActionListener { refreshRecent() } })
                add(JButton("Restart").apply {
                    addActionListener {
                        ApplicationManager.getApplication().executeOnPooledThread {
                            runCatching { server.restart() }
                                .onFailure { showError(project, it) }
                        }
                    }
                })
            }
            add(btns, BorderLayout.SOUTH)
        }

        server.addStatusListener { next ->
            ApplicationManager.getApplication().invokeLater {
                statusLabel.text = when (next) {
                    is ServerStatus.Running -> "Server: v${next.handshake.server_version} (:${next.handshake.port})"
                    is ServerStatus.Starting -> "Server: Starting..."
                    is ServerStatus.Stopped -> if (next.error != null) "Server: Error" else "Server: Stopped"
                }
            }
            if (next is ServerStatus.Running) refreshRecent()
        }
        server.addReviewRefreshListener { refreshRecent() }

        root.add(actionsPanel, BorderLayout.NORTH)
        root.add(JBScrollPane(recentList), BorderLayout.CENTER)
        root.add(footer, BorderLayout.SOUTH)

        val content = ContentFactory.getInstance().createContent(root, "", false)
        toolWindow.contentManager.addContent(content)
    }

    private fun startProjectReview(project: Project, scope: Map<String, Any>) {
        val basePath = project.basePath
        if (basePath.isNullOrBlank()) {
            HunkweaveCockpitEditorProvider.openOrNavigate(project, "/")
            return
        }
        ApplicationManager.getApplication().executeOnPooledThread {
            runCatching {
                val server = HunkweaveServerService.getInstance(project)
                val repos = listOf(mapOf("path" to basePath, "scope" to scope))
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
                    gson.toJson(mapOf("pr" to prTarget, "repo_path" to project.basePath))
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
            Messages.showErrorDialog(project, err.message ?: err.toString(), "Hunkweave Error")
        }
    }
}
