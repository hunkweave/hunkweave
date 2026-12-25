package dev.hunkweave.jetbrains

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.fileEditor.FileEditor
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.FileEditorPolicy
import com.intellij.openapi.fileEditor.FileEditorProvider
import com.intellij.openapi.fileEditor.FileEditorState
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.fileTypes.ex.FakeFileType
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.ui.Messages
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.IconLoader
import com.intellij.openapi.util.UserDataHolderBase
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.testFramework.LightVirtualFile
import java.beans.PropertyChangeListener
import java.net.URLDecoder
import javax.swing.Icon
import javax.swing.JComponent

private object HunkweaveCockpitFileType : FakeFileType() {
    private val icon: Icon =
        IconLoader.getIcon("/icons/hunkweave.svg", HunkweaveCockpitFileType::class.java)

    override fun getName(): String = "Hunkweave Cockpit"
    override fun getDescription(): String = "Hunkweave local code review cockpit"
    override fun getIcon(): Icon = icon
    override fun isMyFileType(file: VirtualFile): Boolean = file is HunkweaveCockpitVirtualFile
}

class HunkweaveCockpitVirtualFile(
    @Volatile var routePath: String = "/",
    val tabKey: String = cockpitTabKey(routePath)
) : LightVirtualFile(
    if (tabKey == "start") {
        "Hunkweave Start"
    } else {
        "Hunkweave ${tabKey.removePrefix("review:").take(8)}"
    },
    HunkweaveCockpitFileType,
    ""
) {
    override fun equals(other: Any?): Boolean =
        other is HunkweaveCockpitVirtualFile && tabKey == other.tabKey
    override fun hashCode(): Int = tabKey.hashCode()
}

class HunkweaveCockpitFileEditor(
    private val project: Project,
    private val vFile: HunkweaveCockpitVirtualFile
) : UserDataHolderBase(), FileEditor {
    private val panel = HunkweaveCockpitPanel(project, vFile.routePath)

    init {
        // Child disposables are disposed (and their MessageBus connections released) with this editor.
        Disposer.register(this, panel)
    }

    fun navigate(path: String) {
        vFile.routePath = path
        panel.navigate(path)
    }

    fun addContextItem(name: String, content: String) {
        panel.addContextItem(name, content)
    }

    fun addContextToReview(reviewId: String, name: String, content: String) {
        panel.addContextToReview(reviewId, name, content)
    }

    fun focusNote(noteId: String, hunkId: String?, contentHash: String?) {
        panel.focusNote(noteId, hunkId, contentHash)
    }

    fun dispatchNativeEditorAction(
        action: String,
        absPath: String,
        startLine: Int,
        endLine: Int,
        selectedText: String
    ) {
        panel.dispatchNativeEditorAction(action, absPath, startLine, endLine, selectedText)
    }

    override fun getComponent(): JComponent = panel.component
    override fun getPreferredFocusedComponent(): JComponent = panel.component
    override fun getName(): String = vFile.name
    override fun getFile(): VirtualFile = vFile
    override fun isModified(): Boolean = false
    override fun isValid(): Boolean = true
    override fun setState(state: FileEditorState) {}
    override fun addPropertyChangeListener(listener: PropertyChangeListener) {}
    override fun removePropertyChangeListener(listener: PropertyChangeListener) {}

    override fun dispose() {
        // `panel` is registered as a child in `init`; the Disposer tears it down.
        // Once the last review tab is gone, clear the stale "N/M hunks" status bar text.
        ApplicationManager.getApplication().invokeLater {
            if (project.isDisposed) return@invokeLater
            if (HunkweaveCockpitEditorProvider.findOpenReviewFile(project) == null) {
                HunkweaveServerService.getInstance(project).notifyReviewProgress(0, 0, "")
            }
        }
    }
}

class HunkweaveCockpitEditorProvider : FileEditorProvider, DumbAware {
    override fun accept(project: Project, file: VirtualFile): Boolean =
        file is HunkweaveCockpitVirtualFile

    override fun createEditor(project: Project, file: VirtualFile): FileEditor =
        HunkweaveCockpitFileEditor(project, file as HunkweaveCockpitVirtualFile)

    override fun getEditorTypeId(): String = "hunkweave-cockpit-editor"
    override fun getPolicy(): FileEditorPolicy = FileEditorPolicy.HIDE_DEFAULT_EDITOR

    companion object {
        private fun withRunningServer(project: Project, action: () -> Unit) {
            ApplicationManager.getApplication().executeOnPooledThread {
                try {
                    HunkweaveServerService.getInstance(project).ensureRunning()
                    ApplicationManager.getApplication().invokeLater {
                        if (project.isDisposed) return@invokeLater
                        try {
                            action()
                        } catch (error: Exception) {
                            Messages.showErrorDialog(
                                project,
                                "Could not open the Hunkweave Start Screen: ${error.message ?: error}",
                                "Hunkweave"
                            )
                        }
                    }
                } catch (error: Exception) {
                    ApplicationManager.getApplication().invokeLater {
                        if (project.isDisposed) return@invokeLater
                        Messages.showErrorDialog(
                            project,
                            "Could not start the Hunkweave server: ${error.message ?: error}",
                            "Hunkweave"
                        )
                    }
                }
            }
        }

        fun addContextToNewReview(project: Project, name: String, content: String) {
            withRunningServer(project) {
                val fem = FileEditorManager.getInstance(project)
                val startFile = fem.openFiles
                    .filterIsInstance<HunkweaveCockpitVirtualFile>()
                    .firstOrNull { it.tabKey == "start" }
                    ?: HunkweaveCockpitVirtualFile("/")
                val editors = fem.openFile(startFile)
                    .filterIsInstance<HunkweaveCockpitFileEditor>()
                editors.forEach { it.addContextItem(name, content) }
            }
        }

        fun addContextToReview(project: Project, reviewId: String, name: String, content: String) {
            withRunningServer(project) {
                val fem = FileEditorManager.getInstance(project)
                val startFile = fem.openFiles
                    .filterIsInstance<HunkweaveCockpitVirtualFile>()
                    .firstOrNull { it.tabKey == "start" }
                    ?: HunkweaveCockpitVirtualFile("/")
                fem.openFile(startFile)
                    .filterIsInstance<HunkweaveCockpitFileEditor>()
                    .forEach { it.addContextToReview(reviewId, name, content) }
            }
        }

        fun findOpenReviewFile(project: Project): HunkweaveCockpitVirtualFile? {
            val fem = FileEditorManager.getInstance(project)
            return fem.openFiles
                .filterIsInstance<HunkweaveCockpitVirtualFile>()
                .firstOrNull { it.tabKey.startsWith("review:") }
        }

        fun dispatchNativeEditorAction(
            project: Project,
            action: String,
            absPath: String,
            startLine: Int,
            endLine: Int,
            selectedText: String
        ) {
            val reviewFile = findOpenReviewFile(project) ?: return
            val fem = FileEditorManager.getInstance(project)
            fem.getAllEditors(reviewFile)
                .filterIsInstance<HunkweaveCockpitFileEditor>()
                .forEach { it.dispatchNativeEditorAction(action, absPath, startLine, endLine, selectedText) }
        }

        fun openOrNavigate(
            project: Project,
            routePath: String = "/",
            focusNoteId: String? = null,
            focusHunkId: String? = null,
            focusContentHash: String? = null
        ) {
            val tabKey = cockpitTabKey(routePath)
            withRunningServer(project) {
                val fem = FileEditorManager.getInstance(project)
                val existingFile = fem.openFiles
                    .filterIsInstance<HunkweaveCockpitVirtualFile>()
                    .firstOrNull { it.tabKey == tabKey }
                if (existingFile != null) {
                    OpenFileDescriptor(project, existingFile).navigate(true)
                    fem.getAllEditors(existingFile)
                        .filterIsInstance<HunkweaveCockpitFileEditor>()
                        .forEach {
                            it.navigate(routePath)
                            if (focusNoteId != null) {
                                it.focusNote(focusNoteId, focusHunkId, focusContentHash)
                            }
                        }
                } else {
                    val file = HunkweaveCockpitVirtualFile(routePath)
                    fem.openFile(file)
                        .filterIsInstance<HunkweaveCockpitFileEditor>()
                        .forEach {
                            if (focusNoteId != null) {
                                it.focusNote(focusNoteId, focusHunkId, focusContentHash)
                            }
                        }
                }
            }
        }
    }
}

private fun cockpitTabKey(routePath: String): String {
    val encodedId = Regex("^/r/([^/?#]+)")
        .find(routePath)
        ?.groupValues
        ?.get(1)
        ?: return "start"
    val reviewId = runCatching { URLDecoder.decode(encodedId, Charsets.UTF_8) }
        .getOrDefault(encodedId)
    return if (reviewId.isBlank()) "start" else "review:$reviewId"
}
