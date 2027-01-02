package dev.revbook.jetbrains

import com.google.gson.Gson
import com.google.gson.reflect.TypeToken
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.TextEditor
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.ui.popup.JBPopupFactory
import com.intellij.ui.ColoredListCellRenderer
import java.io.IOException
import java.nio.ByteBuffer
import javax.swing.JList

private data class ContextReviewTarget(
    val id: String = "",
    val title: String = "",
    val open: Boolean = false
)

private fun addContextToChosenTarget(project: com.intellij.openapi.project.Project, name: String, content: String) {
    val choice = Messages.showDialog(
        project,
        "Choose where to add this context.",
        "RevBook Context Destination",
        arrayOf("New review", "Existing review…"),
        0,
        null
    )
    when (choice) {
        0 -> RevbookCockpitEditorProvider.addContextToNewReview(project, name, content)
        1 -> chooseExistingReview(project, name, content)
    }
}

private fun chooseExistingReview(
    project: com.intellij.openapi.project.Project,
    name: String,
    content: String
) {
    ApplicationManager.getApplication().executeOnPooledThread {
        try {
            val response = RevbookServerService.getInstance(project).apiRequest("/api/recent")
            check(response.ok) { "Could not load recent reviews (HTTP ${response.status})." }
            val type = object : TypeToken<List<ContextReviewTarget>>() {}.type
            val reviews: List<ContextReviewTarget> = Gson().fromJson<List<ContextReviewTarget>>(response.bodyText, type).orEmpty()
            val openReviews = reviews.filter { it.open }
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                if (openReviews.isEmpty()) {
                    Messages.showInfoMessage(project, "There are no open reviews to add context to.", "RevBook")
                    return@invokeLater
                }
                JBPopupFactory.getInstance()
                    .createPopupChooserBuilder(openReviews)
                    .setRenderer(
                        object : ColoredListCellRenderer<ContextReviewTarget>() {
                            override fun customizeCellRenderer(
                                list: JList<out ContextReviewTarget>,
                                value: ContextReviewTarget?,
                                index: Int,
                                selected: Boolean,
                                hasFocus: Boolean
                            ) {
                                if (value != null) {
                                    append("${value.title.ifBlank { value.id }} (${value.id.take(8)})")
                                }
                            }
                        }
                    )
                    .setTitle("RevBook: Choose Review")
                    .setAdText("A separate review version will be created; the original review will remain unchanged.")
                    .setItemChosenCallback { chosen ->
                        RevbookCockpitEditorProvider.addContextToReview(
                            project,
                            chosen.id,
                            name,
                            content
                        )
                    }
                    .createPopup()
                    .showCenteredInCurrentWindow(project)
            }
        } catch (error: Exception) {
            ApplicationManager.getApplication().invokeLater {
                if (project.isDisposed) return@invokeLater
                Messages.showErrorDialog(
                    project,
                    "Could not load recent Revbook reviews: ${error.message ?: error}",
                    "RevBook"
                )
            }
        }
    }
}

class AddFileContextAction : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(event: AnActionEvent) {
        event.presentation.isEnabledAndVisible = event.getData(CommonDataKeys.VIRTUAL_FILE)?.isDirectory == false
    }

    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        val file = event.getData(CommonDataKeys.VIRTUAL_FILE) ?: return
        val editor = FileEditorManager.getInstance(project)
            .getEditors(file)
            .filterIsInstance<TextEditor>()
            .firstOrNull()
        val document = editor?.editor?.document
        val useBuffer = if (document == null) {
            false
        } else {
            val choice = Messages.showDialog(
                project,
                "Choose which version of ${file.name} to add as context.",
                "RevBook Context",
                arrayOf("Current Editor Buffer", "Saved File", "Cancel"),
                0,
                null
            )
            when (choice) {
                0 -> true
                1 -> false
                else -> return
            }
        }
        val source = if (useBuffer) "current buffer" else "saved file"
        if (useBuffer) {
            val content = document?.text ?: return
            if (content.isBlank()) {
                Messages.showWarningDialog(project, "The selected file is empty.", "RevBook Context")
                return
            }
            addContextToChosenTarget(project, "File ($source): ${file.path}", content)
            return
        }
        ApplicationManager.getApplication().executeOnPooledThread {
            try {
                val bytes = ReadAction.compute<ByteArray, IOException> { file.contentsToByteArray() }
                val content = Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
                ApplicationManager.getApplication().invokeLater {
                    if (project.isDisposed) return@invokeLater
                    if (content.isBlank()) {
                        Messages.showWarningDialog(project, "The selected file is empty.", "RevBook Context")
                        return@invokeLater
                    }
                    addContextToChosenTarget(project, "File ($source): ${file.path}", content)
                }
            } catch (error: IOException) {
                ApplicationManager.getApplication().invokeLater {
                    if (project.isDisposed) return@invokeLater
                    Messages.showErrorDialog(
                        project,
                        "Could not read the file as UTF-8 text: ${error.message ?: error}",
                        "RevBook Context"
                    )
                }
            }
        }
    }
}

class AddSelectionContextAction : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(event: AnActionEvent) {
        val editor = event.getData(CommonDataKeys.EDITOR)
        event.presentation.isEnabledAndVisible = editor?.selectionModel?.hasSelection() == true
    }

    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        val editor = event.getData(CommonDataKeys.EDITOR) ?: return
        val file = event.getData(CommonDataKeys.VIRTUAL_FILE) ?: return
        val selection = editor.selectionModel
        if (!selection.hasSelection()) return

        val startOffset = selection.selectionStart
        val endOffset = selection.selectionEnd
        val startLine = editor.document.getLineNumber(startOffset)
        val endLine = editor.document.getLineNumber(endOffset)
        val endColumn = endOffset - editor.document.getLineStartOffset(endLine)
        val lastLine = if (endLine > startLine && endColumn == 0) endLine else endLine + 1
        val name = "Selection: ${file.path}:${startLine + 1}-$lastLine"
        val content = selection.selectedText.orEmpty()
        if (content.isBlank()) return
        addContextToChosenTarget(project, name, content)
    }
}

abstract class NativeRevbookReviewAction(
    private val actionKind: String
) : AnAction(), DumbAware {
    override fun getActionUpdateThread(): ActionUpdateThread = ActionUpdateThread.BGT

    override fun update(event: AnActionEvent) {
        val project = event.project
        val file = event.getData(CommonDataKeys.VIRTUAL_FILE)
        val editor = event.getData(CommonDataKeys.EDITOR)
        event.presentation.isEnabledAndVisible =
            project != null &&
                file != null &&
                !file.isDirectory &&
                editor != null &&
                RevbookCockpitEditorProvider.findOpenReviewFile(project) != null
    }

    override fun actionPerformed(event: AnActionEvent) {
        val project = event.project ?: return
        val editor = event.getData(CommonDataKeys.EDITOR) ?: return
        val file = event.getData(CommonDataKeys.VIRTUAL_FILE) ?: return
        val doc = editor.document
        val selection = editor.selectionModel
        val startLine: Int
        val endLine: Int
        val selectedText: String
        if (selection.hasSelection()) {
            val s = doc.getLineNumber(selection.selectionStart)
            val e = doc.getLineNumber(selection.selectionEnd)
            val endCol = selection.selectionEnd - doc.getLineStartOffset(e)
            startLine = s + 1
            endLine = if (e > s && endCol == 0) e else e + 1
            selectedText = selection.selectedText.orEmpty()
        } else {
            val caretLine = editor.caretModel.logicalPosition.line.coerceIn(0, maxOf(0, doc.lineCount - 1))
            startLine = caretLine + 1
            endLine = startLine
            selectedText = if (doc.lineCount > 0) {
                val ls = doc.getLineStartOffset(caretLine)
                val le = doc.getLineEndOffset(caretLine)
                doc.charsSequence.subSequence(ls, le).toString()
            } else {
                ""
            }
        }
        RevbookCockpitEditorProvider.dispatchNativeEditorAction(
            project = project,
            action = actionKind,
            absPath = file.path,
            startLine = startLine,
            endLine = endLine,
            selectedText = selectedText
        )
    }
}

class ExplainInRevbookAction : NativeRevbookReviewAction("explain")
class AddNoteInRevbookAction : NativeRevbookReviewAction("note")
class WalkthroughInRevbookAction : NativeRevbookReviewAction("walkthrough")
