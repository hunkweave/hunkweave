package dev.hunkweave.jetbrains

import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.options.Configurable
import com.intellij.openapi.ui.ComboBox
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JComponent

@State(
    name = "HunkweaveSettings",
    storages = [Storage("hunkweave.xml")]
)
@Service(Service.Level.APP)
class HunkweaveSettings : PersistentStateComponent<HunkweaveSettings.State> {
    data class State(
        var binaryPath: String = "",
        var defaultStrategy: String = "default"
    )

    private var state = State()

    override fun getState(): State = state

    override fun loadState(state: State) {
        this.state = state
    }

    companion object {
        fun getInstance(): HunkweaveSettings =
            ApplicationManager.getApplication().getService(HunkweaveSettings::class.java)
    }
}

class HunkweaveConfigurable : Configurable {
    private var binaryField: JBTextField? = null
    private var strategyBox: ComboBox<String>? = null

    override fun getDisplayName(): String = "Hunkweave"

    override fun createComponent(): JComponent {
        val settings = HunkweaveSettings.getInstance().state
        val bin = JBTextField(settings.binaryPath)
        bin.emptyText.text = "Leave blank to auto-detect on PATH or download"
        val strategy = ComboBox(arrayOf("default", "digest-ai", "ast-hybrid", "none"))
        strategy.selectedItem = settings.defaultStrategy

        binaryField = bin
        strategyBox = strategy

        return FormBuilder.createFormBuilder()
            .addLabeledComponent("Hunkweave binary path:", bin, 1, false)
            .addLabeledComponent("Default Quick Start strategy:", strategy, 1, false)
            .addComponentFillVertically(javax.swing.JPanel(), 0)
            .panel
    }

    override fun isModified(): Boolean {
        val settings = HunkweaveSettings.getInstance().state
        return (binaryField?.text?.trim() ?: "") != settings.binaryPath ||
            (strategyBox?.selectedItem as? String ?: "default") != settings.defaultStrategy
    }

    override fun apply() {
        val settings = HunkweaveSettings.getInstance().state
        settings.binaryPath = binaryField?.text?.trim() ?: ""
        settings.defaultStrategy = strategyBox?.selectedItem as? String ?: "default"
    }

    override fun reset() {
        val settings = HunkweaveSettings.getInstance().state
        binaryField?.text = settings.binaryPath
        strategyBox?.selectedItem = settings.defaultStrategy
    }

    override fun disposeUIResources() {
        binaryField = null
        strategyBox = null
    }
}
