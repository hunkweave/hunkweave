package dev.hunkweave.jetbrains

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.StatusBar
import com.intellij.openapi.wm.StatusBarWidget
import com.intellij.openapi.wm.StatusBarWidgetFactory
import com.intellij.util.Consumer
import java.awt.Component
import java.awt.event.MouseEvent
import java.net.URLEncoder

class HunkweaveStatusBarWidgetFactory : StatusBarWidgetFactory {
    override fun getId(): String = WIDGET_ID
    override fun getDisplayName(): String = "Hunkweave Review Progress"
    override fun isAvailable(project: Project): Boolean = true

    override fun createWidget(project: Project): StatusBarWidget = HunkweaveStatusBarWidget(project)

    override fun disposeWidget(widget: StatusBarWidget) {
        Disposer.dispose(widget)
    }

    override fun canBeEnabledOn(statusBar: StatusBar): Boolean = true

    companion object {
        const val WIDGET_ID = "HunkweaveStatusBar"
    }
}

private class HunkweaveStatusBarWidget(
    private val project: Project
) : StatusBarWidget, StatusBarWidget.TextPresentation {
    private var statusBar: StatusBar? = null
    private val server = HunkweaveServerService.getInstance(project)

    private val progressListener: (Triple<Int, Int, String>?) -> Unit = {
        ApplicationManager.getApplication().invokeLater {
            statusBar?.updateWidget(HunkweaveStatusBarWidgetFactory.WIDGET_ID)
        }
    }

    init {
        server.addProgressListener(progressListener)
    }

    override fun ID(): String = HunkweaveStatusBarWidgetFactory.WIDGET_ID
    override fun getPresentation(): StatusBarWidget.WidgetPresentation = this

    override fun install(statusBar: StatusBar) {
        this.statusBar = statusBar
    }

    override fun dispose() {
        server.removeProgressListener(progressListener)
        statusBar = null
    }

    override fun getText(): String {
        val progress = server.activeProgress ?: return ""
        return "Hunkweave: ${progress.first}/${progress.second} hunks"
    }

    override fun getAlignment(): Float = Component.LEFT_ALIGNMENT
    override fun getTooltipText(): String = "Open Hunkweave Review Cockpit"

    override fun getClickConsumer(): Consumer<MouseEvent> = Consumer {
        val reviewId = server.activeProgress?.third
        val route = if (!reviewId.isNullOrBlank()) {
            val encoded = URLEncoder.encode(reviewId, Charsets.UTF_8).replace("+", "%20")
            "/r/$encoded"
        } else {
            "/"
        }
        HunkweaveCockpitEditorProvider.openOrNavigate(project, route)
    }
}
