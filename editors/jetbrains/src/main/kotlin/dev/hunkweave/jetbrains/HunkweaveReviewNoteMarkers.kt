package dev.hunkweave.jetbrains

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
import java.nio.file.Path
import javax.swing.Icon

data class HunkweaveReviewNoteMarker(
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

class HunkweaveReviewNoteMarkers(private val project: Project) : Disposable {
    private val notesByReview = mutableMapOf<String, List<HunkweaveReviewNoteMarker>>()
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
                override fun selectionChanged(event: FileEditorManagerEvent) {
                    val cockpit = event.newFile as? HunkweaveCockpitVirtualFile ?: return
                    activateReview(cockpit.tabKey.removePrefix("review:").takeIf {
                        cockpit.tabKey.startsWith("review:")
                    })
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

    fun updateReviewNotes(reviewId: String, markers: List<HunkweaveReviewNoteMarker>) {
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

    private fun addMarkers(editor: Editor, markers: List<HunkweaveReviewNoteMarker>) {
        if (editor.document.lineCount == 0) return
        val file = FileDocumentManager.getInstance().getFile(editor.document) ?: return
        val normalizedFilePath = FileUtil.toSystemIndependentName(file.path)
        markers.filter { marker -> pathFor(marker) == normalizedFilePath }.forEach { marker ->
            val line = (marker.lineStart - 1).coerceIn(0, editor.document.lineCount - 1)
            val model = editor.markupModel
            val color = if (marker.changed) Color(217, 119, 6) else Color(100, 116, 139)
            val highlighter = model.addLineHighlighter(
                line,
                HighlighterLayer.ADDITIONAL_SYNTAX,
                TextAttributes(null, null, color, EffectType.BOXED, Font.PLAIN)
            )
            highlighter.errorStripeTooltip = buildString {
                append(if (marker.changed) "Hunkweave note — code changed" else "Hunkweave review note")
                marker.severity?.let { append(" · ").append(it) }
                append("\n").append(marker.body)
            }
            highlighter.gutterIconRenderer = noteGutterRenderer(marker)
            applied.add(Triple(editor, model, highlighter))
        }
    }

    private fun noteGutterRenderer(marker: HunkweaveReviewNoteMarker): GutterIconRenderer =
        NoteGutterIconRenderer(marker)

    private inner class NoteGutterIconRenderer(
        val marker: HunkweaveReviewNoteMarker
    ) : GutterIconRenderer() {
        override fun getIcon(): Icon = AllIcons.General.BalloonInformation

        override fun getTooltipText(): String = buildString {
            append(if (marker.changed) "Hunkweave note — code changed" else "Hunkweave review note")
            marker.severity?.let { append(" · ").append(it) }
            append("\n").append(marker.body)
        }

        override fun getClickAction(): AnAction = object : AnAction() {
            override fun actionPerformed(event: AnActionEvent) {
                val reviewId = activeReviewId ?: return
                HunkweaveCockpitEditorProvider.openOrNavigate(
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

    private fun pathFor(marker: HunkweaveReviewNoteMarker): String? =
        resolveRepoPath(marker.repoRoot, marker.relPath)?.let {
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
        fun getInstance(project: Project): HunkweaveReviewNoteMarkers =
            project.getService(HunkweaveReviewNoteMarkers::class.java)

        fun resolveRepoPath(repoRoot: String, relPath: String): Path? {
            if (repoRoot.isBlank() || relPath.isBlank() || relPath.contains('\u0000')) return null
            return runCatching {
                val root = Path.of(repoRoot).toAbsolutePath().normalize()
                val target = root.resolve(relPath).normalize()
                if (target.startsWith(root)) target else null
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
