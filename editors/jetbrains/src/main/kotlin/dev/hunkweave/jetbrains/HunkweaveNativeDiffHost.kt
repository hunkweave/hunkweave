package dev.hunkweave.jetbrains

import com.google.gson.JsonParser
import com.intellij.diff.DiffContentFactory
import com.intellij.diff.DiffManager
import com.intellij.diff.DiffRequestPanel
import com.intellij.diff.requests.SimpleDiffRequest
import com.intellij.openapi.fileTypes.FileTypeManager
import com.intellij.openapi.vfs.VfsUtilCore
import java.net.URLEncoder
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.LogicalPosition
import com.intellij.openapi.editor.ScrollType
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.editor.markup.GutterIconRenderer
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.HighlighterTargetArea
import com.intellij.openapi.editor.markup.MarkupModel
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.io.FileUtil
import com.intellij.openapi.vcs.changes.ChangeListManager
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.ui.JBColor
import java.awt.BorderLayout
import java.awt.Color
import java.awt.Component
import java.awt.Font
import java.awt.Graphics
import java.awt.Graphics2D
import java.awt.RenderingHints
import java.nio.file.Path
import java.util.concurrent.TimeUnit
import javax.swing.Icon
import javax.swing.JComponent
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.SwingConstants
import javax.swing.SwingUtilities
import javax.swing.Timer

data class NativeWalkthroughStep(
    val id: String,
    val index: Int,
    val startLine: Int,
    val endLine: Int,
    val title: String
)

/** Crisp 16x16 numbered gutter badge icon rendered inside IntelliJ's native diff editor. */
class WalkthroughStepBadgeIcon(
    val stepNumber: Int,
    val active: Boolean
) : Icon {
    override fun getIconWidth(): Int = 16
    override fun getIconHeight(): Int = 16

    override fun paintIcon(c: Component?, g: Graphics, x: Int, y: Int) {
        val g2 = g.create() as Graphics2D
        try {
            g2.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON)
            g2.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON)
            val fill = if (active) Color(0x25, 0x63, 0xEB) else JBColor(Color(0xE2, 0xE8, 0xF0), Color(0x33, 0x41, 0x55))
            val fg = if (active) Color.WHITE else JBColor(Color(0x33, 0x41, 0x55), Color(0xE2, 0xE8, 0xF0))
            g2.color = fill
            g2.fillRoundRect(x + 1, y + 1, 14, 14, 6, 6)
            g2.color = fg
            val label = stepNumber.coerceAtLeast(1).toString()
            g2.font = Font(Font.SANS_SERIF, Font.BOLD, if (label.length > 1) 9 else 10)
            val fm = g2.fontMetrics
            val tx = x + (16 - fm.stringWidth(label)) / 2
            val ty = y + (16 - fm.height) / 2 + fm.ascent
            g2.drawString(label, tx, ty)
        } finally {
            g2.dispose()
        }
    }

    override fun equals(other: Any?): Boolean =
        other is WalkthroughStepBadgeIcon && other.stepNumber == stepNumber && other.active == active

    override fun hashCode(): Int = 31 * stepNumber + if (active) 1 else 0
}

private class WalkthroughGutterRenderer(
    private val step: NativeWalkthroughStep,
    private val active: Boolean,
    private val onClick: (String) -> Unit
) : GutterIconRenderer() {
    private val badgeIcon = WalkthroughStepBadgeIcon(step.index, active)

    override fun getIcon(): Icon = badgeIcon
    override fun getTooltipText(): String = "Step ${step.index}: ${step.title} (L${step.startLine}–${step.endLine})"
    override fun getAlignment(): Alignment = Alignment.CENTER
    override fun isNavigateAction(): Boolean = true
    override fun getClickAction(): AnAction = object : AnAction() {
        override fun actionPerformed(e: AnActionEvent) {
            onClick(step.id)
        }
    }

    override fun equals(other: Any?): Boolean =
        other is WalkthroughGutterRenderer && other.step == step && other.active == active

    override fun hashCode(): Int = 31 * step.hashCode() + if (active) 1 else 0
}

/**
 * Lightweight embedded IntelliJ `DiffRequestPanel` host paired with the single JCEF Web Shell
 * inside a `JBSplitter`. Handles file switching, caret-to-web sync, and walkthrough gutter badges.
 */
class HunkweaveNativeDiffHost(
    private val project: Project,
    parentDisposable: Disposable,
    private val onWalkthroughStepClicked: (String) -> Unit,
    private val onCaretLineChanged: (String, String, Int) -> Unit
) : Disposable {
    private val log = Logger.getInstance(HunkweaveNativeDiffHost::class.java)
    private val diffPanel: DiffRequestPanel = DiffManager.getInstance().createRequestPanel(project, this, null)
    private val placeholder = JLabel(
        "Select a file in the Hunkweave sidebar to inspect it in IntelliJ's native diff.",
        SwingConstants.CENTER
    )
    private val rootPanel = JPanel(BorderLayout()).apply {
        add(placeholder, BorderLayout.CENTER)
    }
    private var diffMounted = false
    private var currentRepoRoot: String? = null
    private var currentRelPath: String? = null
    private var currentReviewId: String? = null
    private var currentAbsPathNormalized: String? = null
    private var suppressingCaret = false
    private var rightDocument: com.intellij.openapi.editor.Document? = null
    private val mountTimer = Timer(120) {}.apply { isRepeats = false }

    private var lastWalkRepoRoot: String? = null
    private var lastWalkRelPath: String? = null
    private var lastWalkActiveId: String? = null
    private var lastWalkSteps: List<NativeWalkthroughStep> = emptyList()

    private val walkthroughHighlighters = mutableListOf<Pair<MarkupModel, RangeHighlighter>>()
    private var caretEditor: Editor? = null
    private var caretListener: CaretListener? = null
    private var pendingCaretLine: Int = 1
    @Volatile private var isDisposed = false
    private val caretTimer = Timer(180) {
        if (isDisposed || project.isDisposed) return@Timer
        val rr = currentRepoRoot ?: return@Timer
        val rp = currentRelPath ?: return@Timer
        if (!suppressingCaret) onCaretLineChanged(rr, rp, pendingCaretLine)
    }.apply { isRepeats = false }

    val component: JComponent
        get() = rootPanel

    init {
        Disposer.register(parentDisposable, this)
    }

    fun showFile(
        repoRoot: String,
        relPath: String,
        line: Int,
        reviewId: String? = null,
        repoId: String? = null,
        rangeLabel: String? = null
    ) {
        val absPath = HunkweaveReviewNoteMarkers.resolveRepoPath(
            repoRoot,
            relPath,
            HunkweaveServerService.getInstance(project).allowedRepoRoots()
        ) ?: run {
            log.warn("Refusing native diff path outside repository root: $relPath")
            return
        }
        val normAbs = FileUtil.toSystemIndependentName(absPath.normalize().toString())
        val sameFile =
            currentRepoRoot == repoRoot &&
                currentRelPath == relPath &&
                currentReviewId == reviewId &&
                diffMounted

        if (sameFile) {
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                scrollToLine(line)
                reapplyWalkthroughIfMatching()
            }
            return
        }

        // Always update current target immediately so rapid switches don't drop requests.
        currentRepoRoot = repoRoot
        currentRelPath = relPath
        currentReviewId = reviewId
        currentAbsPathNormalized = normAbs

        ApplicationManager.getApplication().executeOnPooledThread {
            if (project.isDisposed) return@executeOnPooledThread
            val vFile = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(absPath)
            val snapshotBase = if (!reviewId.isNullOrBlank() && !repoId.isNullOrBlank()) {
                fetchReviewFileSide(reviewId, repoId, relPath, "base")
            } else {
                null
            }
            val snapshotHead = if (!reviewId.isNullOrBlank() && !repoId.isNullOrBlank()) {
                fetchReviewFileSide(reviewId, repoId, relPath, "head")
            } else {
                null
            }
            val baseText = snapshotBase ?: if (vFile != null) readBaseContent(repoRoot, relPath, vFile) else ""
            val diskText = vFile?.let { vf ->
                runCatching { VfsUtilCore.loadText(vf) }.getOrNull()
            }
            val useLiveDiskFile = vFile != null && (
                snapshotHead == null ||
                    (diskText != null && diskText.replace("\r\n", "\n") == snapshotHead.replace("\r\n", "\n"))
                )
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                if (currentRepoRoot != repoRoot || currentRelPath != relPath || currentReviewId != reviewId) {
                    return@invokeLater
                }
                val factory = DiffContentFactory.getInstance()
                val fileType = vFile?.fileType ?: FileTypeManager.getInstance().getFileTypeByFileName(relPath)
                val beforeContent = factory.create(project, baseText, fileType)
                val afterContent = if (useLiveDiskFile && vFile.isValid) {
                    factory.create(project, vFile)
                } else {
                    factory.create(project, snapshotHead.orEmpty(), fileType)
                }
                val label = rangeLabel?.takeIf { it.isNotBlank() }
                val leftTitle = if (label != null) "Base ($label)" else "Base / HEAD"
                val rightTitle = if (useLiveDiskFile) {
                    "Working Tree ($relPath)"
                } else {
                    "Review Head (${label ?: relPath})"
                }
                val request = SimpleDiffRequest(
                    relPath,
                    beforeContent,
                    afterContent,
                    leftTitle,
                    rightTitle
                )
                if (!diffMounted) {
                    rootPanel.removeAll()
                    rootPanel.add(diffPanel.component, BorderLayout.CENTER)
                    diffMounted = true
                    rootPanel.revalidate()
                    rootPanel.repaint()
                }
                rightDocument = (afterContent as? com.intellij.diff.contents.DocumentContent)?.document
                diffPanel.setRequest(request)
                // Allow DiffRequestPanel a brief swing tick to realize its live editor before scrolling/marking.
                mountTimer.stop()
                mountTimer.actionListeners.forEach { mountTimer.removeActionListener(it) }
                mountTimer.addActionListener {
                    if (!project.isDisposed && !isDisposed) {
                        attachCaretListener()
                        scrollToLine(line)
                        reapplyWalkthroughIfMatching()
                    }
                }
                mountTimer.start()
            }
        }
    }

    private fun fetchReviewFileSide(
        reviewId: String,
        repoId: String,
        relPath: String,
        side: String
    ): String? {
        return runCatching {
            val enc = { s: String -> URLEncoder.encode(s, Charsets.UTF_8).replace("+", "%20") }
            val url = "/api/r/${enc(reviewId)}/file-context?repo_id=${enc(repoId)}&path=${enc(relPath)}&side=$side&start_line=1&end_line=200000"
            val res = HunkweaveServerService.getInstance(project).apiRequest(url)
            if (!res.ok) return@runCatching null
            val obj = JsonParser.parseString(res.bodyText).asJsonObject
            if (obj.get("is_binary")?.asBoolean == true) return@runCatching null
            val lines = obj.getAsJsonArray("lines") ?: return@runCatching null
            lines.joinToString("\n") { it.asString }
        }.getOrNull()
    }

    fun updateWalkthrough(
        repoRoot: String,
        relPath: String,
        activeStepId: String?,
        steps: List<NativeWalkthroughStep>
    ) {
        lastWalkRepoRoot = repoRoot
        lastWalkRelPath = relPath
        lastWalkActiveId = activeStepId
        lastWalkSteps = normalizeWalkthroughSteps(steps)
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            clearWalkthroughHighlighters()
            reapplyWalkthroughIfMatching(scrollActive = true)
        }
    }

    fun clearWalkthrough() {
        lastWalkRepoRoot = null
        lastWalkRelPath = null
        lastWalkActiveId = null
        lastWalkSteps = emptyList()
        ApplicationManager.getApplication().invokeLater {
            if (!project.isDisposed) clearWalkthroughHighlighters()
        }
    }

    private fun reapplyWalkthroughIfMatching(scrollActive: Boolean = false) {
        clearWalkthroughHighlighters()
        val steps = lastWalkSteps
        if (steps.isEmpty()) return
        if (currentRepoRoot != lastWalkRepoRoot || currentRelPath != lastWalkRelPath) return
        val editor = findActiveRightEditor() ?: return
        val doc = editor.document
        if (doc.lineCount == 0) return

        val model = editor.markupModel
        val activeAttrs = TextAttributes(
            null,
            JBColor(Color(0xDB, 0xEA, 0xFE, 120), Color(0x1E, 0x3A, 0x8A, 110)),
            null,
            null,
            Font.PLAIN
        )
        for (step in steps) {
            val isActive = if (lastWalkActiveId != null) step.id == lastWalkActiveId else step.index == 1
            val startIdx = (step.startLine - 1).coerceIn(0, doc.lineCount - 1)
            val endIdx = (step.endLine - 1).coerceIn(startIdx, doc.lineCount - 1)

            val badgeHighlighter = model.addLineHighlighter(
                startIdx,
                HighlighterLayer.ADDITIONAL_SYNTAX,
                if (isActive) activeAttrs else null
            )
            badgeHighlighter.gutterIconRenderer = WalkthroughGutterRenderer(step, isActive) { clickedId ->
                onWalkthroughStepClicked(clickedId)
            }
            badgeHighlighter.errorStripeTooltip = "Step ${step.index}: ${step.title}"
            walkthroughHighlighters.add(model to badgeHighlighter)

            if (isActive) {
                val startOffset = doc.getLineStartOffset(startIdx)
                val endOffset = doc.getLineEndOffset(endIdx)
                val band = model.addRangeHighlighter(
                    startOffset,
                    endOffset,
                    HighlighterLayer.SELECTION - 1,
                    activeAttrs,
                    HighlighterTargetArea.LINES_IN_RANGE
                )
                walkthroughHighlighters.add(model to band)
                if (scrollActive) {
                    scrollEditorToLine(editor, step.startLine)
                }
            }
        }
    }

    private fun clearWalkthroughHighlighters() {
        walkthroughHighlighters.forEach { (model, h) ->
            runCatching { model.removeHighlighter(h) }
        }
        walkthroughHighlighters.clear()
    }

    /** The editor showing the "after" side, matched by its exact [Document] so historical snapshots resolve too. */
    private fun findActiveRightEditor(): Editor? {
        val rightDoc = rightDocument ?: return null
        return EditorFactory.getInstance().allEditors.firstOrNull { editor ->
            editor.project == project &&
                !editor.isDisposed &&
                editor.document === rightDoc &&
                SwingUtilities.isDescendingFrom(editor.component, diffPanel.component)
        }
    }

    private fun attachCaretListener() {
        detachCaretListener()
        val editor = findActiveRightEditor() ?: return
        val listener = object : CaretListener {
            override fun caretPositionChanged(event: CaretEvent) {
                if (suppressingCaret) return
                pendingCaretLine = event.newPosition.line + 1
                caretTimer.restart()
            }
        }
        editor.caretModel.addCaretListener(listener, this)
        caretEditor = editor
        caretListener = listener
    }

    private fun detachCaretListener() {
        val ed = caretEditor
        val ls = caretListener
        if (ed != null && ls != null && !ed.isDisposed) {
            runCatching { ed.caretModel.removeCaretListener(ls) }
        }
        caretEditor = null
        caretListener = null
    }

    private fun scrollToLine(line: Int) {
        val editor = findActiveRightEditor() ?: return
        scrollEditorToLine(editor, line)
    }

    private fun scrollEditorToLine(editor: Editor, line: Int) {
        if (editor.isDisposed || editor.document.lineCount == 0) return
        val lineIdx = (line - 1).coerceIn(0, editor.document.lineCount - 1)
        suppressingCaret = true
        try {
            editor.caretModel.moveToLogicalPosition(LogicalPosition(lineIdx, 0))
            editor.scrollingModel.scrollToCaret(ScrollType.CENTER)
        } finally {
            suppressingCaret = false
        }
    }

    private fun readBaseContent(
        repoRoot: String,
        relPath: String,
        vFile: com.intellij.openapi.vfs.VirtualFile
    ): String {
        val fromVcs = runCatching {
            ChangeListManager.getInstance(project).getChange(vFile)?.beforeRevision?.content
        }.getOrNull()
        if (fromVcs != null) return fromVcs

        return runCatching {
            val normalizedRel = relPath.replace('\\', '/')
            val proc = ProcessBuilder("git", "-C", Path.of(repoRoot).toString(), "show", "HEAD:$normalizedRel")
                .redirectError(ProcessBuilder.Redirect.DISCARD)
                .start()
            try {
                val reader = ApplicationManager.getApplication().executeOnPooledThread(
                    java.util.concurrent.Callable { proc.inputStream.bufferedReader(Charsets.UTF_8).readText() }
                )
                val out = reader.get(3, TimeUnit.SECONDS)
                if (proc.waitFor(1, TimeUnit.SECONDS) && proc.exitValue() == 0) out else ""
            } finally {
                if (proc.isAlive) proc.destroyForcibly()
            }
        }.getOrDefault("")
    }

    override fun dispose() {
        isDisposed = true
        mountTimer.stop()
        caretTimer.stop()
        detachCaretListener()
        clearWalkthroughHighlighters()
    }

    companion object {
        internal fun normalizeWalkthroughSteps(steps: List<NativeWalkthroughStep>): List<NativeWalkthroughStep> {
            return steps
                .filter { it.id.isNotBlank() && it.startLine > 0 }
                .mapIndexed { idx, s ->
                    val safeStart = s.startLine.coerceAtLeast(1)
                    val safeEnd = s.endLine.coerceAtLeast(safeStart)
                    s.copy(
                        index = if (s.index > 0) s.index else idx + 1,
                        startLine = safeStart,
                        endLine = safeEnd
                    )
                }
        }
    }
}
