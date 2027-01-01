package dev.revbook.jetbrains

import com.intellij.icons.AllIcons
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.event.EditorFactoryEvent
import com.intellij.openapi.editor.event.EditorFactoryListener
import com.intellij.openapi.editor.markup.EffectType
import com.intellij.openapi.editor.markup.GutterIconRenderer
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.MarkupModel
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManagerEvent
import com.intellij.openapi.fileEditor.FileEditorManagerListener
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.io.FileUtil
import java.awt.Color
import java.awt.Font
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import javax.swing.Icon

data class RevbookReviewNoteMarker(
    val noteId: String,
    val hunkId: String?,
    val contentHash: String?,
    val repoRoot: String,
    val relPath: String,
    val lineStart: Int,
    val body: String,
    val severity: String?,
    val changed: Boolean
)

class RevbookReviewNoteMarkers(private val project: Project) : Disposable {
    private val notesByReview = mutableMapOf<String, List<RevbookReviewNoteMarker>>()
    private val applied = mutableListOf<Triple<Editor, MarkupModel, RangeHighlighter>>()
    private var activeReviewId: String? = null

    init {
        EditorFactory.getInstance().addEditorFactoryListener(
            object : EditorFactoryListener {
                override fun editorCreated(event: EditorFactoryEvent) {
                    if (event.editor.project == project && activeReviewId != null) render()
                }

                override fun editorReleased(event: EditorFactoryEvent) {
                    applied.removeAll { (editor, model, highlighter) ->
                        if (editor === event.editor) {
                            runCatching { model.removeHighlighter(highlighter) }
                            true
                        } else {
                            false
                        }
                    }
                }
            },
            this
        )
        project.messageBus.connect(this).subscribe(
            FileEditorManagerListener.FILE_EDITOR_MANAGER,
            object : FileEditorManagerListener {
                override fun fileOpened(source: com.intellij.openapi.fileEditor.FileEditorManager, file: com.intellij.openapi.vfs.VirtualFile) {
                    if (file is RevbookCockpitVirtualFile) RevbookTabStateService.syncFromOpenEditors(project)
                }

                override fun fileClosed(source: com.intellij.openapi.fileEditor.FileEditorManager, file: com.intellij.openapi.vfs.VirtualFile) {
                    if (file is RevbookCockpitVirtualFile) RevbookTabStateService.syncFromOpenEditors(project)
                }

                override fun selectionChanged(event: FileEditorManagerEvent) {
                    val cockpit = event.newFile as? RevbookCockpitVirtualFile ?: return
                    val editorReviewId = (event.newEditor as? RevbookCockpitFileEditor)?.activeReviewId()
                    val fallbackId = cockpit.tabKey.removePrefix("review:").takeIf {
                        cockpit.tabKey.startsWith("review:")
                    }
                    activateReview(editorReviewId ?: fallbackId)
                    RevbookTabStateService.syncFromOpenEditors(project)
                }
            }
        )
    }

    fun activateReview(reviewId: String?) {
        onUiThread {
            activeReviewId = reviewId
            render()
        }
    }

    fun updateReviewNotes(reviewId: String, markers: List<RevbookReviewNoteMarker>) {
        onUiThread {
            notesByReview[reviewId] = markers
            if (activeReviewId == reviewId) render()
        }
    }

    fun removeReview(reviewId: String) {
        onUiThread {
            notesByReview.remove(reviewId)
            if (activeReviewId == reviewId) activateReview(null)
        }
    }

    private fun render() {
        val application = ApplicationManager.getApplication()
        if (!application.isDispatchThread) {
            application.invokeLater {
                if (!project.isDisposed) render()
            }
            return
        }
        if (project.isDisposed) return

        applied.forEach { (editor, model, highlighter) ->
            if (!editor.isDisposed) runCatching { model.removeHighlighter(highlighter) }
        }
        applied.clear()

        val markers = activeReviewId?.let(notesByReview::get).orEmpty()
        if (markers.isEmpty()) return

        EditorFactory.getInstance().allEditors.forEach { editor ->
            if (editor.project == project && !editor.isDisposed) {
                addMarkers(editor, markers)
            }
        }
    }

    private fun onUiThread(action: () -> Unit) {
        val application = ApplicationManager.getApplication()
        if (application.isDispatchThread) {
            if (!project.isDisposed) action()
        } else {
            application.invokeLater {
                if (!project.isDisposed) action()
            }
        }
    }

    private fun addMarkers(editor: Editor, markers: List<RevbookReviewNoteMarker>) {
        if (editor.document.lineCount == 0) return
        val file = FileDocumentManager.getInstance().getFile(editor.document) ?: return
        val normalizedFilePath = FileUtil.toSystemIndependentName(file.path)
        markers.filter { marker ->
            val markerPath = pathFor(marker) ?: return@filter false
            FileUtil.pathsEqual(markerPath, normalizedFilePath)
        }.forEach { marker ->
            val line = (marker.lineStart - 1).coerceIn(0, editor.document.lineCount - 1)
            val model = editor.markupModel
            val color = if (marker.changed) Color(217, 119, 6) else Color(100, 116, 139)
            val highlighter = model.addLineHighlighter(
                line,
                HighlighterLayer.ADDITIONAL_SYNTAX,
                TextAttributes(null, null, color, EffectType.BOXED, Font.PLAIN)
            )
            highlighter.errorStripeTooltip = buildString {
                append(if (marker.changed) "Revbook note — code changed" else "RevBook review note")
                marker.severity?.let { append(" · ").append(it) }
                append("\n").append(marker.body)
            }
            highlighter.gutterIconRenderer = noteGutterRenderer(marker)
            applied.add(Triple(editor, model, highlighter))
        }
    }

    private fun noteGutterRenderer(marker: RevbookReviewNoteMarker): GutterIconRenderer =
        NoteGutterIconRenderer(marker)

    private inner class NoteGutterIconRenderer(
        val marker: RevbookReviewNoteMarker
    ) : GutterIconRenderer() {
        override fun getIcon(): Icon = AllIcons.General.BalloonInformation

        override fun getTooltipText(): String = buildString {
            append(if (marker.changed) "Revbook note — code changed" else "RevBook review note")
            marker.severity?.let { append(" · ").append(it) }
            append("\n").append(marker.body)
        }

        override fun getClickAction(): AnAction = object : AnAction() {
            override fun actionPerformed(event: AnActionEvent) {
                val reviewId = activeReviewId ?: return
                RevbookCockpitEditorProvider.openOrNavigate(
                    project,
                    "/r/${java.net.URLEncoder.encode(reviewId, Charsets.UTF_8).replace("+", "%20")}",
                    marker.noteId,
                    marker.hunkId,
                    marker.contentHash
                )
            }
        }

        override fun equals(other: Any?): Boolean =
            other is NoteGutterIconRenderer && other.marker == marker

        override fun hashCode(): Int = marker.hashCode()
    }

    private fun pathFor(marker: RevbookReviewNoteMarker): String? =
        resolveRepoPath(
            marker.repoRoot,
            marker.relPath,
            RevbookServerService.getInstance(project).allowedRepoRoots()
        )?.let {
            FileUtil.toSystemIndependentName(it.toString())
        }

    override fun dispose() {
        val cleanup = {
            applied.forEach { (editor, model, highlighter) ->
                if (!editor.isDisposed) runCatching { model.removeHighlighter(highlighter) }
            }
            applied.clear()
            notesByReview.clear()
        }
        val application = ApplicationManager.getApplication()
        if (application.isDispatchThread) cleanup() else application.invokeLater(cleanup)
    }

    companion object {
        fun getInstance(project: Project): RevbookReviewNoteMarkers =
            project.getService(RevbookReviewNoteMarkers::class.java)

        private fun realPathForContainment(path: Path): Path {
            val normalized = path.toAbsolutePath().normalize()
            val missing = ArrayDeque<Path>()
            var current: Path? = normalized
            while (current != null) {
                try {
                    var resolved = current.toRealPath()
                    while (missing.isNotEmpty()) {
                        resolved = resolved.resolve(missing.removeFirst())
                    }
                    return resolved.normalize()
                } catch (_: Throwable) {
                    val fileName = current.fileName
                    val parent = current.parent
                    if (parent == null || fileName == null) return normalized
                    missing.addFirst(fileName)
                    current = parent
                }
            }
            return normalized
        }

        private const val RENAME_CACHE_TTL_MS = 30_000L
        private val renameCache = ConcurrentHashMap<Path, Pair<Long, Map<String, String>>>()

        internal fun parseGitRenameMap(output: String): Map<String, String> {
            val pairs = mutableListOf<Pair<String, String>>()
            for (raw in output.lineSequence()) {
                val parts = raw.split('\t')
                if (parts.size < 3 || !parts[0].startsWith('R')) continue
                val oldNorm = parts[1].trim().replace('\\', '/')
                val newNorm = parts[2].trim().replace('\\', '/')
                if (oldNorm.isNotEmpty() && newNorm.isNotEmpty() && oldNorm != newNorm) {
                    pairs.add(oldNorm to newNorm)
                }
            }
            val map = mutableMapOf<String, String>()
            for ((oldP, newP) in pairs.asReversed()) {
                map[oldP] = newP
            }
            return map
        }

        internal fun parseGitRenameChain(output: String, startRel: String): String? {
            val start = startRel.replace('\\', '/')
            val map = parseGitRenameMap(output)
            var cur = start
            val seen = mutableSetOf(cur)
            repeat(16) {
                val next = map[cur] ?: return@repeat
                if (!seen.add(next)) return@repeat
                cur = next
            }
            return if (cur != start) cur else null
        }

        private fun getCachedRenameMap(root: Path): Map<String, String> {
            val now = System.currentTimeMillis()
            val cached = renameCache[root]
            if (cached != null && now - cached.first < RENAME_CACHE_TTL_MS) {
                return cached.second
            }
            val loaded = runCatching {
                val proc = ProcessBuilder(
                    "git",
                    "-c",
                    "core.quotePath=false",
                    "log",
                    "-n",
                    "100",
                    "-M",
                    "--diff-filter=R",
                    "--name-status",
                    "--format="
                )
                    .directory(root.toFile())
                    .redirectErrorStream(true)
                    .start()
                val text = proc.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                if (!proc.waitFor(1500, TimeUnit.MILLISECONDS)) {
                    proc.destroyForcibly()
                    emptyMap()
                } else if (proc.exitValue() == 0) {
                    parseGitRenameMap(text)
                } else {
                    emptyMap()
                }
            }.getOrDefault(emptyMap())
            renameCache[root] = now to loaded
            return loaded
        }

        /**
         * Resolves [relPath] inside [repoRoot] and, if the file no longer exists on disk (for example
         * when reviewing a historical commit range before a rename), follows git's rename chain to the
         * live file while still enforcing repository root containment and symlink checks.
         */
        fun resolveExistingRepoPath(
            repoRoot: String,
            relPath: String,
            allowedRoots: Collection<Path>? = null
        ): Path? {
            val absPath = resolveRepoPath(repoRoot, relPath, allowedRoots) ?: return null
            if (Files.isRegularFile(absPath)) return absPath
            val root = runCatching { Path.of(repoRoot).toAbsolutePath().normalize() }.getOrNull()
                ?: return absPath
            val map = getCachedRenameMap(root)
            var cur = relPath.replace('\\', '/')
            val seen = mutableSetOf(cur)
            repeat(16) {
                val next = map[cur] ?: return@repeat
                if (!seen.add(next)) return@repeat
                cur = next
            }
            if (cur != relPath.replace('\\', '/')) {
                val mapped = resolveRepoPath(repoRoot, cur, allowedRoots)
                if (mapped != null && Files.isRegularFile(mapped)) return mapped
            }
            return absPath
        }

        fun resolveRepoPath(
            repoRoot: String,
            relPath: String,
            allowedRoots: Collection<Path>? = null
        ): Path? {
            if (repoRoot.isBlank() || relPath.isBlank() || repoRoot.contains('\u0000') || relPath.contains('\u0000')) {
                return null
            }
            return runCatching {
                if (Path.of(relPath).isAbsolute) return@runCatching null
                val root = Path.of(repoRoot).toAbsolutePath().normalize()
                val realRoot = realPathForContainment(root)
                if (allowedRoots != null) {
                    if (allowedRoots.isEmpty()) return@runCatching null
                    val allowed = allowedRoots.any { candidate ->
                        realRoot.startsWith(realPathForContainment(candidate))
                    }
                    if (!allowed) return@runCatching null
                }
                val target = root.resolve(relPath).normalize()
                if (!target.startsWith(root)) return@runCatching null
                val realTarget = realPathForContainment(target)
                if (realTarget.startsWith(realRoot)) target else null
            }.getOrNull()
        }

        fun reviewIdFromRoute(route: String): String? {
            val encodedId = Regex("^/r/([^/?#]+)").find(route)?.groupValues?.get(1) ?: return null
            return runCatching { java.net.URLDecoder.decode(encodedId, Charsets.UTF_8) }
                .getOrDefault(encodedId)
                .takeIf(String::isNotBlank)
        }
    }
}
