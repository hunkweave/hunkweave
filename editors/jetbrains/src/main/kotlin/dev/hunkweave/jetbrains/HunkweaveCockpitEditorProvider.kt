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
import com.intellij.openapi.util.IconLoader
import com.intellij.openapi.util.UserDataHolderBase
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.testFramework.LightVirtualFile
import java.beans.PropertyChangeListener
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
    @Volatile var routePath: String = "/"
) : LightVirtualFile("Hunkweave Cockpit", HunkweaveCockpitFileType, "") {
    override fun equals(other: Any?): Boolean = other is HunkweaveCockpitVirtualFile
    override fun hashCode(): Int = javaClass.hashCode()
}

class HunkweaveCockpitFileEditor(
    project: Project,
    private val vFile: HunkweaveCockpitVirtualFile
) : UserDataHolderBase(), FileEditor {
    private val panel = HunkweaveCockpitPanel(project, vFile.routePath)

    fun navigate(path: String) {
        vFile.routePath = path
        panel.navigate(path)
    }

    override fun getComponent(): JComponent = panel.component
    override fun getPreferredFocusedComponent(): JComponent = panel.component
    override fun getName(): String = "Hunkweave Cockpit"
    override fun getFile(): VirtualFile = vFile
    override fun isModified(): Boolean = false
    override fun isValid(): Boolean = true
    override fun setState(state: FileEditorState) {}
    override fun addPropertyChangeListener(listener: PropertyChangeListener) {}
    override fun removePropertyChangeListener(listener: PropertyChangeListener) {}

    override fun dispose() {
        panel.dispose()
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
        fun openOrNavigate(project: Project, routePath: String = "/") {
            ApplicationManager.getApplication().executeOnPooledThread {
                HunkweaveServerService.getInstance(project).ensureRunning()
                ApplicationManager.getApplication().invokeLater {
                    val fem = FileEditorManager.getInstance(project)
                    val existingFile = fem.openFiles.filterIsInstance<HunkweaveCockpitVirtualFile>().firstOrNull()
                    if (existingFile != null) {
                        OpenFileDescriptor(project, existingFile).navigate(true)
                        fem.getAllEditors(existingFile)
                            .filterIsInstance<HunkweaveCockpitFileEditor>()
                            .forEach { it.navigate(routePath) }
                    } else {
                        OpenFileDescriptor(project, HunkweaveCockpitVirtualFile(routePath)).navigate(true)
                    }
                }
            }
        }
    }
}
