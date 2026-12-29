package dev.hunkweave.jetbrains

import com.google.gson.JsonParser
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.components.StoragePathMacros
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.startup.ProjectActivity

/**
 * Persists open Hunkweave cockpit tabs per project so closing or restarting the IDE
 * restores the same Start and Review tabs cleanly.
 */
@Service(Service.Level.PROJECT)
@State(
    name = "HunkweaveOpenTabs",
    storages = [Storage(StoragePathMacros.WORKSPACE_FILE)]
)
class HunkweaveTabStateService : PersistentStateComponent<HunkweaveTabStateService.State> {
    data class State(
        var openRoutes: MutableList<String> = mutableListOf(),
        var activeRoute: String? = null
    )

    private var state = State()
    private val lock = Any()

    override fun getState(): State = synchronized(lock) {
        State(
            openRoutes = state.openRoutes.toMutableList(),
            activeRoute = state.activeRoute
        )
    }

    override fun loadState(state: State) {
        synchronized(lock) {
            this.state = State(
                openRoutes = state.openRoutes
                    .map(String::trim)
                    .filter { it.startsWith("/") }
                    .distinct()
                    .toMutableList(),
                activeRoute = state.activeRoute?.trim()?.takeIf { it.startsWith("/") }
            )
        }
    }

    fun recordOpenTabs(routes: List<String>, activeRoute: String?) {
        val cleaned = routes
            .map(String::trim)
            .filter { it.startsWith("/") }
            .distinct()
        val normalizedActive = activeRoute?.trim()?.takeIf { it in cleaned } ?: cleaned.lastOrNull()
        synchronized(lock) {
            state = State(
                openRoutes = cleaned.toMutableList(),
                activeRoute = normalizedActive
            )
        }
    }

    fun snapshot(): Pair<List<String>, String?> = synchronized(lock) {
        state.openRoutes.toList() to state.activeRoute
    }

    companion object {
        fun getInstance(project: Project): HunkweaveTabStateService =
            project.getService(HunkweaveTabStateService::class.java)

        fun syncFromOpenEditors(project: Project) {
            if (project.isDisposed) return
            val fem = FileEditorManager.getInstance(project)
            val routes = fem.openFiles
                .filterIsInstance<HunkweaveCockpitVirtualFile>()
                .map { it.routePath }
            val active = (fem.selectedFiles.firstOrNull() as? HunkweaveCockpitVirtualFile)?.routePath
            getInstance(project).recordOpenTabs(routes, active)
        }
    }
}

/**
 * Restores previously open Hunkweave tabs after project reopen without blocking IDE startup.
 * Deleted reviews are skipped gracefully so dead tabs are never resurrected.
 */
class HunkweaveTabRestoreActivity : ProjectActivity {
    private val log = Logger.getInstance(HunkweaveTabRestoreActivity::class.java)

    override suspend fun execute(project: Project) {
        if (project.isDisposed) return
        val (routes, activeRoute) = HunkweaveTabStateService.getInstance(project).snapshot()
        if (routes.isEmpty()) return

        val validRoutes = runCatching {
            val server = HunkweaveServerService.getInstance(project)
            server.ensureRunning()
            val validIds: Set<String>? = runCatching {
                val res = server.apiRequest("/api/recent", "GET", null)
                if (!res.ok) return@runCatching null
                val arr = JsonParser.parseString(res.bodyText).asJsonArray
                arr.mapNotNull { el ->
                    el.takeIf { it.isJsonObject }
                        ?.asJsonObject
                        ?.get("id")
                        ?.takeIf { it.isJsonPrimitive }
                        ?.asString
                }.toSet()
            }.getOrNull()

            routes.filter { route ->
                val reviewId = HunkweaveReviewNoteMarkers.reviewIdFromRoute(route)
                reviewId == null || reviewId == "__demo__" || validIds == null || reviewId in validIds
            }
        }.getOrElse { err ->
            log.warn("Could not restore Hunkweave tabs on project open", err)
            return
        }

        if (validRoutes.isEmpty() || project.isDisposed) return
        val ordered = if (activeRoute != null && activeRoute in validRoutes) {
            validRoutes.filter { it != activeRoute } + activeRoute
        } else {
            validRoutes
        }

        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            val fem = FileEditorManager.getInstance(project)
            val alreadyOpenKeys = fem.openFiles
                .filterIsInstance<HunkweaveCockpitVirtualFile>()
                .map { it.tabKey }
                .toSet()
            ordered.forEach { route ->
                val file = HunkweaveCockpitVirtualFile(route)
                if (file.tabKey !in alreadyOpenKeys) {
                    fem.openFile(file, route == activeRoute)
                }
            }
        }
    }
}
