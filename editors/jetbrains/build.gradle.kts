import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.zip.GZIPInputStream

plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.1.10"
    id("org.jetbrains.intellij.platform") version "2.3.0"
}

val pluginVersion: String by project
group = "dev.hunkweave"
version = pluginVersion

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        intellijIdeaCommunity("2024.3")
        bundledPlugin("Git4Idea")
        testFramework(org.jetbrains.intellij.platform.gradle.TestFrameworkType.Platform)
    }
    testImplementation("junit:junit:4.13.2")
}

kotlin {
    jvmToolchain(21)
    compilerOptions {
        allWarningsAsErrors.set(true)
    }
}

val syncWeb by tasks.registering {
    val webDistDir = rootProject.layout.projectDirectory.dir("../../web/dist")
    val outWebDir = layout.projectDirectory.dir("src/main/resources/web")
    inputs.dir(webDistDir)
    outputs.dir(outWebDir)

    doLast {
        val srcRoot = webDistDir.asFile
        if (!srcRoot.resolve("index.html").isFile) {
            throw GradleException(
                "Missing ${srcRoot.resolve("index.html")} — run `pnpm --dir web build` first."
            )
        }
        val destRoot = outWebDir.asFile
        destRoot.deleteRecursively()
        destRoot.mkdirs()

        srcRoot.walkTopDown().forEach { srcFile ->
            val rel = srcFile.relativeTo(srcRoot)
            if (srcFile.isDirectory) {
                destRoot.resolve(rel).mkdirs()
                return@forEach
            }
            val relPath = rel.path
            if (relPath.endsWith(".js.gz") || relPath.endsWith(".css.gz")) {
                val outFile = destRoot.resolve(relPath.removeSuffix(".gz"))
                outFile.parentFile.mkdirs()
                GZIPInputStream(FileInputStream(srcFile)).use { gz ->
                    FileOutputStream(outFile).use { out -> gz.copyTo(out) }
                }
            } else {
                val outFile = destRoot.resolve(relPath)
                outFile.parentFile.mkdirs()
                srcFile.copyTo(outFile, overwrite = true)
            }
        }
    }
}

tasks.processResources {
    dependsOn(syncWeb)
}

val generatePluginMetadata by tasks.registering {
    val versionValue = pluginVersion
    val outputDir = layout.buildDirectory.dir("generated/resources/hunkweave")
    inputs.property("pluginVersion", versionValue)
    outputs.dir(outputDir)

    doLast {
        val outFile = outputDir.get().file("hunkweave-plugin.properties").asFile
        outFile.parentFile.mkdirs()
        outFile.writeText("version=$versionValue\n")
    }
}

sourceSets.named("main") {
    resources.srcDir(generatePluginMetadata)
}

fun changelogSectionHtml(changelogFile: java.io.File, version: String): String {
    if (!changelogFile.isFile) return ""
    val cleanVer = version.removePrefix("v")
    val lines = changelogFile.readLines()
    val captured = mutableListOf<String>()
    var inSection = false
    for (line in lines) {
        if (line.startsWith("## ")) {
            if (inSection) break
            if (line.startsWith("## [$cleanVer]") || line.startsWith("## [v$cleanVer]")) {
                inSection = true
            }
            continue
        }
        if (inSection) captured.add(line)
    }
    if (captured.isEmpty()) return ""

    fun escapeHtml(text: String): String = text
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")

    fun formatInline(text: String): String {
        var s = escapeHtml(text)
        s = Regex("\\[([^\\]]+)\\]\\([^)]+\\)").replace(s, "$1")
        s = Regex("\\*\\*([^*]+)\\*\\*").replace(s, "<b>$1</b>")
        s = Regex("`([^`]+)`").replace(s, "<code>$1</code>")
        return s
    }

    val sb = StringBuilder()
    var inList = false
    for (raw in captured) {
        val line = raw.trim()
        if (line.isEmpty()) {
            if (inList) {
                sb.append("</ul>\n")
                inList = false
            }
            continue
        }
        if (line.startsWith("### ")) {
            if (inList) {
                sb.append("</ul>\n")
                inList = false
            }
            sb.append("<h4>").append(formatInline(line.removePrefix("### ").trim())).append("</h4>\n")
        } else if (line.startsWith("- ")) {
            if (!inList) {
                sb.append("<ul>\n")
                inList = true
            }
            sb.append("  <li>").append(formatInline(line.removePrefix("- ").trim())).append("</li>\n")
        } else {
            if (inList) {
                sb.append("</ul>\n")
                inList = false
            }
            sb.append("<p>").append(formatInline(line)).append("</p>\n")
        }
    }
    if (inList) sb.append("</ul>\n")
    return sb.toString().trim()
}

intellijPlatform {
    pluginConfiguration {
        id = "dev.hunkweave.jetbrains"
        name = "Hunkweave"
        version = pluginVersion
        changeNotes = provider {
            changelogSectionHtml(
                rootProject.layout.projectDirectory.file("../../CHANGELOG.md").asFile,
                pluginVersion
            )
        }

        ideaVersion {
            sinceBuild = "243"
            untilBuild = provider { null }
        }
    }

    pluginVerification {
        ides {
            recommended()
        }
    }

    publishing {
        token = providers.environmentVariable("JETBRAINS_TOKEN")
        channels = provider {
            if (pluginVersion.contains("-")) listOf("eap") else listOf("default")
        }
    }
}
