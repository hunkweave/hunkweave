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

intellijPlatform {
    pluginConfiguration {
        id = "dev.hunkweave.jetbrains"
        name = "Hunkweave"
        version = pluginVersion

        ideaVersion {
            sinceBuild = "243"
            untilBuild = provider { null }
        }
    }

    publishing {
        token = providers.environmentVariable("JETBRAINS_TOKEN")
        channels = provider {
            if (pluginVersion.contains("-")) listOf("eap") else listOf("default")
        }
    }
}
