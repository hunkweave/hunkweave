package dev.revbook.jetbrains

import com.intellij.codeInsight.daemon.impl.HighlightInfo
import com.intellij.codeInsight.daemon.impl.HighlightInfoType
import com.intellij.lang.LanguageDocumentation
import com.intellij.lang.folding.FoldingBuilderEx
import com.intellij.lang.folding.LanguageFolding
import com.intellij.lang.annotation.HighlightSeverity
import com.intellij.openapi.application.ReadAction
import com.intellij.openapi.diagnostic.Logger
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.impl.DocumentMarkupModel
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.progress.ProcessCanceledException
import com.intellij.openapi.project.DumbService
import com.intellij.openapi.project.Project
import com.intellij.openapi.roots.ProjectFileIndex
import com.intellij.openapi.util.io.FileUtil
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VfsUtilCore
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.psi.PsiElement
import com.intellij.psi.PsiErrorElement
import com.intellij.psi.PsiFile
import com.intellij.psi.PsiManager
import com.intellij.psi.PsiNamedElement
import com.intellij.psi.PsiPolyVariantReference
import com.intellij.psi.PsiReference
import com.intellij.psi.search.GlobalSearchScope
import com.intellij.psi.search.searches.ReferencesSearch
import com.intellij.psi.util.PsiTreeUtil
import com.intellij.util.Processor
import com.intellij.util.concurrency.AppExecutorUtil
import org.jetbrains.concurrency.CancellablePromise
import java.nio.file.Path
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Reusable PSI-backed code intelligence service powering both Option 1 (IDE-backed Web Diff)
 * and Option 2 (Native Diff host). Every query runs inside a ReadAction off the EDT, guards
 * against indexing mode (DumbService), and validates repository paths before reading files.
 */
/** `runCatching` that never swallows cancellation / control-flow exceptions (PCE, IndexNotReadyException). */
internal inline fun <T> runCatchingIde(block: () -> T): Result<T> =
    try {
        Result.success(block())
    } catch (e: Throwable) {
        if (e is com.intellij.openapi.diagnostic.ControlFlowException) throw e
        Result.failure(e)
    }

class RevbookIdeIntelligenceService(private val project: Project) {
    private val log = Logger.getInstance(RevbookIdeIntelligenceService::class.java)
    private val activeHoverPromise = AtomicReference<CancellablePromise<*>?>(null)

    private fun <T> runCancellableRead(
        timeoutMs: Int,
        requireSmart: Boolean = false,
        cancelSlot: AtomicReference<CancellablePromise<*>?>? = null,
        defaultValue: T,
        computation: () -> T
    ): T {
        if (project.isDisposed) return defaultValue
        if (requireSmart && DumbService.isDumb(project)) return defaultValue
        val expired = AtomicBoolean(false)
        var builder = ReadAction.nonBlocking<T> {
            if (project.isDisposed || expired.get()) defaultValue else computation()
        }.expireWhen { project.isDisposed || expired.get() }
        if (requireSmart) {
            builder = builder.inSmartMode(project)
        }
        val promise = builder.submit(AppExecutorUtil.getAppExecutorService())
        cancelSlot?.getAndSet(promise)?.cancel()
        return try {
            promise.blockingGet(timeoutMs, TimeUnit.MILLISECONDS) ?: defaultValue
        } catch (_: TimeoutException) {
            expired.set(true)
            promise.cancel()
            defaultValue
        } catch (_: CancellationException) {
            defaultValue
        } catch (e: ExecutionException) {
            val cause = e.cause
            if (cause is com.intellij.openapi.project.IndexNotReadyException) throw cause
            if (cause is ProcessCanceledException) return defaultValue
            log.debug("Non-blocking IDE intelligence read failed", cause ?: e)
            defaultValue
        } finally {
            expired.set(true)
            cancelSlot?.compareAndSet(promise, null)
            if (!promise.isDone) promise.cancel()
        }
    }

    fun capabilities(): Map<String, Any> = mapOf(
        "ide" to "jetbrains",
        "hover" to true,
        "definition" to true,
        "folding" to true,
        "diagnostics" to true,
        "references" to true,
        "nativeDiffEmbed" to true,
        "indexing" to DumbService.isDumb(project)
    )

    fun handle(method: String, params: Map<String, Any?>): Any {
        return when (method) {
            "capabilities" -> capabilities()
            "folding" -> {
                val repoRoot = params.str("repoRoot") ?: throw IllegalArgumentException("Missing repoRoot")
                val relPath = params.str("relPath") ?: throw IllegalArgumentException("Missing relPath")
                folding(repoRoot, relPath)
            }
            "hover" -> {
                val repoRoot = params.str("repoRoot") ?: throw IllegalArgumentException("Missing repoRoot")
                val relPath = params.str("relPath") ?: throw IllegalArgumentException("Missing relPath")
                val line = params.int("line") ?: 1
                val column = params.int("column") ?: 1
                hover(repoRoot, relPath, line, column)
            }
            "hoverLink" -> {
                val repoRoot = params.str("repoRoot") ?: throw IllegalArgumentException("Missing repoRoot")
                val relPath = params.str("relPath") ?: throw IllegalArgumentException("Missing relPath")
                val line = params.int("line") ?: 1
                val column = params.int("column") ?: 1
                val link = params.str("link") ?: throw IllegalArgumentException("Missing link")
                hoverLink(repoRoot, relPath, line, column, link)
            }
            "definition" -> {
                val repoRoot = params.str("repoRoot") ?: throw IllegalArgumentException("Missing repoRoot")
                val relPath = params.str("relPath") ?: throw IllegalArgumentException("Missing relPath")
                val line = params.int("line") ?: 1
                val column = params.int("column") ?: 1
                definition(repoRoot, relPath, line, column)
            }
            "diagnostics" -> {
                val repoRoot = params.str("repoRoot") ?: throw IllegalArgumentException("Missing repoRoot")
                val relPath = params.str("relPath") ?: throw IllegalArgumentException("Missing relPath")
                diagnostics(repoRoot, relPath)
            }
            "references" -> {
                val repoRoot = params.str("repoRoot") ?: throw IllegalArgumentException("Missing repoRoot")
                val relPath = params.str("relPath") ?: throw IllegalArgumentException("Missing relPath")
                val line = params.int("line") ?: 1
                val column = params.int("column") ?: 1
                references(repoRoot, relPath, line, column)
            }
            else -> throw IllegalArgumentException("Unsupported intelligence method: $method")
        }
    }

    fun isSafeOpenableFile(vFile: VirtualFile): Boolean {
        return runCancellableRead(timeoutMs = 1500, defaultValue = false) {
            if (project.isDisposed) return@runCancellableRead false
            val index = ProjectFileIndex.getInstance(project)
            index.isInContent(vFile) || index.isInLibrary(vFile) || index.isInLibraryClasses(vFile) || index.isInLibrarySource(vFile)
        }
    }

    private fun resolveValidatedFile(repoRoot: String, relPath: String): Pair<Path, VirtualFile>? {
        val absPath = RevbookReviewNoteMarkers.resolveExistingRepoPath(
            repoRoot,
            relPath,
            RevbookServerService.getInstance(project).allowedRepoRoots()
        )
            ?: throw SecurityException("Refusing path outside repository root: $relPath")
        val vFile = LocalFileSystem.getInstance().findFileByNioFile(absPath)
            ?: LocalFileSystem.getInstance().refreshAndFindFileByNioFile(absPath)
            ?: return null
        return absPath to vFile
    }

    fun folding(repoRoot: String, relPath: String): Map<String, Any> {
        val (_, vFile) = resolveValidatedFile(repoRoot, relPath)
            ?: return mapOf("ranges" to emptyList<Map<String, Any?>>(), "source" to "ide")
        return runCancellableRead(
            timeoutMs = 3500,
            defaultValue = mapOf("ranges" to emptyList<Map<String, Any?>>(), "source" to "ide")
        ) {
            if (project.isDisposed || !vFile.isValid) {
                return@runCancellableRead mapOf("ranges" to emptyList<Map<String, Any?>>(), "source" to "ide")
            }
            val psiFile = PsiManager.getInstance(project).findFile(vFile)
                ?: return@runCancellableRead mapOf("ranges" to emptyList<Map<String, Any?>>(), "source" to "ide")
            val document = FileDocumentManager.getInstance().getDocument(vFile)
                ?: return@runCancellableRead mapOf("ranges" to emptyList<Map<String, Any?>>(), "source" to "ide")
            if (document.lineCount == 0) {
                return@runCancellableRead mapOf("ranges" to emptyList<Map<String, Any?>>(), "source" to "ide")
            }

            val builders = LanguageFolding.INSTANCE.allForLanguage(psiFile.language)
            val raw = mutableListOf<FoldCandidate>()
            for (builder in builders) {
                val descriptors = runCatchingIde {
                    if (builder is FoldingBuilderEx) {
                        builder.buildFoldRegions(psiFile, document, false)
                    } else {
                        val node = psiFile.node ?: return@runCatchingIde emptyArray()
                        builder.buildFoldRegions(node, document)
                    }
                }.getOrElse { err ->
                    log.debug("FoldingBuilder failed for ${vFile.name}", err)
                    emptyArray()
                }
                for (desc in descriptors) {
                    val range = desc.range
                    val startOffset = range.startOffset.coerceIn(0, document.textLength)
                    val endOffset = range.endOffset.coerceIn(startOffset, document.textLength)
                    var startLine = document.getLineNumber(startOffset) + 1
                    val endLine = document.getLineNumber((endOffset - 1).coerceAtLeast(startOffset)) + 1
                    if (endLine <= startLine) continue
                    var lineStart = document.getLineStartOffset(startLine - 1)
                    var lineEnd = document.getLineEndOffset(startLine - 1)
                    var headerText = document.charsSequence.subSequence(lineStart, lineEnd).toString().trim()
                    if (Regex("^(\\{|\\)|->|where\\b)").containsMatchIn(headerText)) {
                        val declPattern = Regex("^((pub(\\(.*?\\))?|export|default|async|override|private|protected|public|suspend|static)\\s+)*(fn|function|def|fun|func|struct|enum|trait|impl|class|interface|if|else\\s+if|for|while|loop|match|switch|try)\\b")
                        val minLine = (startLine - 6).coerceAtLeast(1)
                        for (candidate in (startLine - 1) downTo minLine) {
                            val cs = document.getLineStartOffset(candidate - 1)
                            val ce = document.getLineEndOffset(candidate - 1)
                            val cText = document.charsSequence.subSequence(cs, ce).toString().trim()
                            if (declPattern.containsMatchIn(cText)) {
                                startLine = candidate
                                lineStart = cs
                                lineEnd = ce
                                headerText = cText
                                break
                            }
                        }
                    }
                    val psiClass = runCatchingIde { desc.element.psi?.javaClass?.simpleName.orEmpty() }.getOrDefault("")
                    val kind = classifyFoldKind(psiClass, headerText)
                    raw.add(
                        FoldCandidate(
                            startLine = startLine,
                            endLine = endLine,
                            kind = kind,
                            label = headerText.take(60).ifEmpty { null }
                        )
                    )
                }
            }
            val deduped = dedupAndSortFolds(raw).map { f ->
                mapOf(
                    "start_line" to f.startLine,
                    "end_line" to f.endLine,
                    "kind" to f.kind,
                    "label" to f.label
                )
            }
            mapOf("ranges" to deduped, "source" to "ide")
        }
    }

    fun hover(repoRoot: String, relPath: String, line: Int, column: Int): Map<String, Any?> {
        val (_, vFile) = resolveValidatedFile(repoRoot, relPath) ?: return emptyMap()
        if (DumbService.isDumb(project)) {
            return mapOf("indexing" to true)
        }
        return runCancellableRead(
            timeoutMs = 2200,
            requireSmart = true,
            cancelSlot = activeHoverPromise,
            defaultValue = emptyMap()
        ) {
            if (project.isDisposed || !vFile.isValid) return@runCancellableRead emptyMap()
            val (psiFile, document, offset) = locatePosition(vFile, line, column) ?: return@runCancellableRead emptyMap()
            val leaf = findTokenLeaf(psiFile, offset) ?: return@runCancellableRead emptyMap()
            val refTarget = resolveReferenceTarget(psiFile, offset)
            val target = refTarget ?: leaf.parent ?: leaf
            val symbolName = (target as? PsiNamedElement)?.name ?: leaf.text?.take(80)

            val docProvider = LanguageDocumentation.INSTANCE.forLanguage(target.language)
                ?: LanguageDocumentation.INSTANCE.forLanguage(leaf.language)
            val rawQuick = runCatchingIde { docProvider?.getQuickNavigateInfo(target, leaf) }.getOrNull()
            val rawDoc = runCatchingIde { docProvider?.generateDoc(target, leaf) }.getOrNull()

            val signature = rawQuick?.let(::stripHtmlToPlain)?.trim()?.takeIf { it.isNotEmpty() }
            val docsHtml = rawDoc?.let(::sanitizeDocHtml)?.takeIf { it.isNotBlank() }
            val normRepoRoot = FileUtil.toSystemIndependentName(Path.of(repoRoot).normalize().toString()).trimEnd('/')
            val externalUrls = collectExternalUrls(docProvider, target, leaf)
            val sourceTarget = resolveSourceLocation(target, normRepoRoot)
            val symbolKind = classifyPsiSymbolKind(target)
            val hasDefinition = sourceTarget != null
            val isAtDefinition = refTarget == null || (
                sourceTarget != null &&
                    sourceTarget["repoRelPath"] == relPath &&
                    ((sourceTarget["line"] as? Int)?.let { kotlin.math.abs(it - line) <= 1 } == true)
                )

            if (signature == null && docsHtml == null && externalUrls.isEmpty()) {
                return@runCancellableRead mapOf(
                    "symbolName" to symbolName,
                    "symbolKind" to symbolKind,
                    "isAtDefinition" to isAtDefinition,
                    "hasDefinition" to hasDefinition,
                    "sourceTarget" to sourceTarget
                )
            }
            mapOf(
                "signature" to signature,
                "docsHtml" to docsHtml,
                "symbolName" to symbolName,
                "symbolKind" to symbolKind,
                "isAtDefinition" to isAtDefinition,
                "hasDefinition" to hasDefinition,
                "externalUrls" to externalUrls,
                "sourceTarget" to sourceTarget
            )
        }
    }

    fun hoverLink(repoRoot: String, relPath: String, line: Int, column: Int, link: String): Map<String, Any?> {
        val (_, vFile) = resolveValidatedFile(repoRoot, relPath) ?: return emptyMap()
        if (DumbService.isDumb(project)) {
            return mapOf("indexing" to true)
        }
        return runCancellableRead(
            timeoutMs = 2500,
            requireSmart = true,
            cancelSlot = activeHoverPromise,
            defaultValue = mapOf("symbolName" to link.substringAfterLast("::").substringAfterLast('.'))
        ) {
            if (project.isDisposed || !vFile.isValid) return@runCancellableRead emptyMap()
            val (psiFile, _, offset) = locatePosition(vFile, line, column) ?: return@runCancellableRead emptyMap()
            val leaf = findTokenLeaf(psiFile, offset) ?: return@runCancellableRead emptyMap()
            val refTarget = resolveReferenceTarget(psiFile, offset)
            val context = refTarget ?: leaf.parent ?: leaf
            val psiManager = PsiManager.getInstance(project)
            val docProvider = LanguageDocumentation.INSTANCE.forLanguage(context.language)
                ?: LanguageDocumentation.INSTANCE.forLanguage(leaf.language)
            val resolved = runCatchingIde {
                docProvider?.getDocumentationElementForLink(psiManager, link, context)
            }.getOrNull()
                ?: runCatchingIde {
                    LanguageDocumentation.INSTANCE.forLanguage(leaf.language)
                        ?.getDocumentationElementForLink(psiManager, link, leaf)
                }.getOrNull()
                ?: return@runCancellableRead mapOf("symbolName" to link.substringAfterLast("::").substringAfterLast('.'))

            val resolvedProvider = LanguageDocumentation.INSTANCE.forLanguage(resolved.language) ?: docProvider
            val rawQuick = runCatchingIde { resolvedProvider?.getQuickNavigateInfo(resolved, context) }.getOrNull()
            val rawDoc = runCatchingIde { resolvedProvider?.generateDoc(resolved, context) }.getOrNull()
            val signature = rawQuick?.let(::stripHtmlToPlain)?.trim()?.takeIf { it.isNotEmpty() }
            val docsHtml = rawDoc?.let(::sanitizeDocHtml)?.takeIf { it.isNotBlank() }
            val symbolName = (resolved as? PsiNamedElement)?.name
                ?: link.substringAfterLast("::").substringAfterLast('.')
            val normRepoRoot = FileUtil.toSystemIndependentName(Path.of(repoRoot).normalize().toString()).trimEnd('/')
            val externalUrls = collectExternalUrls(resolvedProvider, resolved, context)
            val sourceTarget = resolveSourceLocation(resolved, normRepoRoot)
            mapOf(
                "signature" to signature,
                "docsHtml" to docsHtml,
                "symbolName" to symbolName,
                "symbolKind" to classifyPsiSymbolKind(resolved),
                "isAtDefinition" to false,
                "hasDefinition" to (sourceTarget != null),
                "externalUrls" to externalUrls,
                "sourceTarget" to sourceTarget
            )
        }
    }

    fun definition(repoRoot: String, relPath: String, line: Int, column: Int): Map<String, Any?> {
        val (_, vFile) = resolveValidatedFile(repoRoot, relPath)
            ?: return mapOf("targets" to emptyList<Map<String, Any?>>())
        if (DumbService.isDumb(project)) {
            return mapOf("targets" to emptyList<Map<String, Any?>>(), "indexing" to true)
        }
        val normRepoRoot = FileUtil.toSystemIndependentName(Path.of(repoRoot).normalize().toString()).trimEnd('/')
        return runCancellableRead(
            timeoutMs = 3000,
            requireSmart = true,
            defaultValue = mapOf("targets" to emptyList<Map<String, Any?>>())
        ) {
            if (project.isDisposed || !vFile.isValid) {
                return@runCancellableRead mapOf("targets" to emptyList<Map<String, Any?>>())
            }
            val (psiFile, _, offset) = locatePosition(vFile, line, column)
                ?: return@runCancellableRead mapOf("targets" to emptyList<Map<String, Any?>>())
            val elements = resolveAllReferenceTargets(psiFile, offset)
            val seen = mutableSetOf<Pair<String, Int>>()
            val targets = mutableListOf<Map<String, Any?>>()

            for (el in elements) {
                if (targets.size >= 10) break
                val nav = el.navigationElement ?: el
                val targetFile = nav.containingFile?.virtualFile ?: continue
                val targetDoc = readDocumentTextLines(targetFile) ?: continue
                if (targetDoc.isEmpty()) continue
                val docObj = FileDocumentManager.getInstance().getDocument(targetFile)
                val targetLine = if (docObj != null && docObj.lineCount > 0) {
                    val safeOffset = nav.textOffset.coerceIn(0, docObj.textLength)
                    docObj.getLineNumber(safeOffset) + 1
                } else {
                    lineForOffset(targetDoc, nav.textOffset)
                }
                val targetCol = if (docObj != null && docObj.lineCount > 0) {
                    val safeOffset = nav.textOffset.coerceIn(0, docObj.textLength)
                    val ls = docObj.getLineStartOffset(targetLine - 1)
                    (safeOffset - ls) + 1
                } else {
                    1
                }
                val absPath = FileUtil.toSystemIndependentName(targetFile.path)
                if (!seen.add(absPath to targetLine)) continue
                val repoRel = if (absPath.startsWith("$normRepoRoot/")) {
                    absPath.removePrefix("$normRepoRoot/")
                } else {
                    null
                }
                var declElement: PsiElement = nav
                if (docObj != null && docObj.lineCount > 0) {
                    var current: PsiElement? = nav
                    for (depth in 0..8) {
                        val curr = current ?: break
                        if (curr is PsiFile) break
                        val tr = curr.textRange ?: break
                        val sLine = docObj.getLineNumber(tr.startOffset.coerceIn(0, docObj.textLength)) + 1
                        val eLine = docObj.getLineNumber((tr.endOffset - 1).coerceIn(0, docObj.textLength)) + 1
                        val span = eLine - sLine + 1
                        val className = curr.javaClass.simpleName
                        if (span <= 1200 && sLine <= targetLine && eLine >= targetLine) {
                            if (isDeclarationPsiClass(className)) {
                                declElement = curr
                                break
                            }
                            if (eLine > sLine && sLine in (targetLine - 1)..targetLine && depth <= 1) {
                                declElement = curr
                            }
                        }
                        current = curr.parent ?: break
                    }
                }
                val declRange = declElement.textRange
                val elemStartLine = if (docObj != null && docObj.lineCount > 0 && declRange != null) {
                    docObj.getLineNumber(declRange.startOffset.coerceIn(0, docObj.textLength)) + 1
                } else {
                    targetLine
                }
                val elemEndLine = if (docObj != null && docObj.lineCount > 0 && declRange != null) {
                    docObj.getLineNumber((declRange.endOffset - 1).coerceIn(0, docObj.textLength)) + 1
                } else {
                    targetLine + 10
                }
                val previewStart = minOf(elemStartLine, targetLine).coerceAtLeast(1)
                val expandedEnd = expandDeclarationEndLine(
                    targetDoc,
                    previewStart,
                    maxOf(elemEndLine, targetLine)
                )
                val rawEnd = maxOf(expandedEnd, targetLine + 10).coerceAtMost(targetDoc.size)
                val maxEnd = (previewStart + 249).coerceAtMost(targetDoc.size)
                val previewEnd = rawEnd.coerceAtMost(maxEnd)
                val previewTruncated = rawEnd > maxEnd
                val previewLines = if (previewStart <= previewEnd) {
                    targetDoc.subList(previewStart - 1, previewEnd).toList()
                } else {
                    emptyList()
                }
                targets.add(
                    mapOf(
                        "repoRelPath" to repoRel,
                        "absPath" to absPath,
                        "line" to targetLine,
                        "column" to targetCol,
                        "symbolName" to ((nav as? PsiNamedElement)?.name ?: (el as? PsiNamedElement)?.name),
                        "previewStartLine" to previewStart,
                        "previewLines" to previewLines,
                        "previewTruncated" to previewTruncated
                    )
                )
            }
            mapOf("targets" to targets)
        }
    }

    fun diagnostics(repoRoot: String, relPath: String): Map<String, Any?> {
        val (_, vFile) = resolveValidatedFile(repoRoot, relPath)
            ?: return mapOf("diagnostics" to emptyList<Map<String, Any?>>())
        val indexing = DumbService.isDumb(project)
        return runCancellableRead(
            timeoutMs = 2500,
            defaultValue = mapOf("diagnostics" to emptyList<Map<String, Any?>>(), "indexing" to indexing)
        ) {
            if (project.isDisposed || !vFile.isValid) {
                return@runCancellableRead mapOf("diagnostics" to emptyList<Map<String, Any?>>(), "indexing" to indexing)
            }
            val document = FileDocumentManager.getInstance().getDocument(vFile)
                ?: return@runCancellableRead mapOf("diagnostics" to emptyList<Map<String, Any?>>(), "indexing" to indexing)

            val markupItems = mutableListOf<DiagnosticItem>()
            val markup = DocumentMarkupModel.forDocument(document, project, false)
            if (markup != null) {
                for (highlighter in markup.allHighlighters) {
                    if (markupItems.size >= 200) break
                    val info = HighlightInfo.fromRangeHighlighter(highlighter) ?: continue
                    val desc = info.description?.trim()?.takeIf { it.isNotEmpty() } ?: continue
                    val tags = classifyDiagnosticTags(info)
                    val severity = when {
                        info.severity.compareTo(HighlightSeverity.ERROR) >= 0 -> "error"
                        info.severity.compareTo(HighlightSeverity.WEAK_WARNING) >= 0 -> "warning"
                        tags.isNotEmpty() -> "info"
                        else -> continue
                    }
                    val startOffset = highlighter.startOffset.coerceIn(0, document.textLength)
                    val endOffset = highlighter.endOffset.coerceIn(startOffset, document.textLength)
                    val lineIdx = document.getLineNumber(startOffset)
                    val lineStartOffset = document.getLineStartOffset(lineIdx)
                    val lineEndOffset = document.getLineEndOffset(lineIdx)
                    val startCol = (startOffset - lineStartOffset) + 1
                    val endCol = (endOffset.coerceAtMost(lineEndOffset) - lineStartOffset) + 1
                    markupItems.add(
                        DiagnosticItem(
                            line = lineIdx + 1,
                            startCol = startCol,
                            endCol = endCol.coerceAtLeast(startCol),
                            severity = severity,
                            message = desc,
                            source = info.inspectionToolId,
                            tags = tags
                        )
                    )
                }
            }

            // Collect instant PSI syntax errors even when the file is not open in an editor tab.
            val syntaxItems = mutableListOf<DiagnosticItem>()
            val psiFile = PsiManager.getInstance(project).findFile(vFile)
            if (psiFile != null && document.lineCount > 0) {
                val errors = runCatchingIde {
                    PsiTreeUtil.collectElementsOfType(psiFile, PsiErrorElement::class.java)
                }.getOrDefault(emptyList())
                for (err in errors) {
                    if (syntaxItems.size >= 200) break
                    val range = err.textRange ?: continue
                    val startOffset = range.startOffset.coerceIn(0, document.textLength)
                    val lineIdx = document.getLineNumber(startOffset)
                    val lineStartOffset = document.getLineStartOffset(lineIdx)
                    val lineEndOffset = document.getLineEndOffset(lineIdx)
                    val rawEnd = range.endOffset.coerceIn(startOffset, document.textLength)
                    val adjustedEnd = if (rawEnd > startOffset) {
                        rawEnd.coerceAtMost(lineEndOffset)
                    } else {
                        (startOffset + 1).coerceAtMost(lineEndOffset)
                    }
                    val startCol = (startOffset - lineStartOffset) + 1
                    val endCol = ((adjustedEnd - lineStartOffset) + 1).coerceAtLeast(startCol)
                    val message = err.errorDescription.trim().ifEmpty { "Syntax error" }
                    syntaxItems.add(
                        DiagnosticItem(
                            line = lineIdx + 1,
                            startCol = startCol,
                            endCol = endCol,
                            severity = "error",
                            message = message,
                            source = "syntax"
                        )
                    )
                }
            }

            val merged = mergeDiagnostics(markupItems, syntaxItems).map { item ->
                val map = mutableMapOf<String, Any?>(
                    "line" to item.line,
                    "startCol" to item.startCol,
                    "endCol" to item.endCol,
                    "severity" to item.severity,
                    "message" to item.message,
                    "source" to item.source
                )
                if (item.tags.isNotEmpty()) {
                    map["tags"] = item.tags
                }
                map
            }
            mapOf("diagnostics" to merged, "indexing" to indexing)
        }
    }

    fun references(repoRoot: String, relPath: String, line: Int, column: Int): Map<String, Any?> {
        val (_, vFile) = resolveValidatedFile(repoRoot, relPath)
            ?: return mapOf("symbol" to "", "references" to emptyList<Map<String, Any?>>(), "truncated" to false)
        if (DumbService.isDumb(project)) {
            return mapOf(
                "symbol" to "",
                "references" to emptyList<Map<String, Any?>>(),
                "truncated" to false,
                "indexing" to true
            )
        }
        val normRepoRoot = FileUtil.toSystemIndependentName(Path.of(repoRoot).normalize().toString()).trimEnd('/')
        return runCancellableRead(
            timeoutMs = 4000,
            requireSmart = true,
            defaultValue = mapOf(
                "symbol" to "",
                "references" to emptyList<Map<String, Any?>>(),
                "truncated" to false
            )
        ) {
            if (project.isDisposed || !vFile.isValid) {
                return@runCancellableRead mapOf(
                    "symbol" to "",
                    "references" to emptyList<Map<String, Any?>>(),
                    "truncated" to false
                )
            }
            val (psiFile, _, offset) = locatePosition(vFile, line, column)
                ?: return@runCancellableRead mapOf(
                    "symbol" to "",
                    "references" to emptyList<Map<String, Any?>>(),
                    "truncated" to false
                )
            val leaf = findTokenLeaf(psiFile, offset)
            val target = resolveReferenceTarget(psiFile, offset)
                ?: generateSequence(leaf) { it.parent }
                    .take(4)
                    .filterIsInstance<PsiNamedElement>()
                    .firstOrNull()
                ?: return@runCancellableRead mapOf(
                    "symbol" to "",
                    "references" to emptyList<Map<String, Any?>>(),
                    "truncated" to false
                )
            val symbolName = (target as? PsiNamedElement)?.name ?: leaf?.text.orEmpty()
            val matches = mutableListOf<Map<String, Any?>>()
            val seen = mutableSetOf<Pair<String, Int>>()
            var truncated = false

            ReferencesSearch.search(target, GlobalSearchScope.projectScope(project))
                .forEach(Processor { ref: PsiReference ->
                    if (matches.size >= 60) {
                        truncated = true
                        return@Processor false
                    }
                    val el = ref.element
                    val refFile = el.containingFile?.virtualFile ?: return@Processor true
                    val doc = FileDocumentManager.getInstance().getDocument(refFile) ?: return@Processor true
                    if (doc.lineCount == 0) return@Processor true
                    val safeOffset = el.textOffset.coerceIn(0, doc.textLength)
                    val lineIdx = doc.getLineNumber(safeOffset)
                    val lineNum = lineIdx + 1
                    val absPath = FileUtil.toSystemIndependentName(refFile.path)
                    if (!seen.add(absPath to lineNum)) return@Processor true
                    val ls = doc.getLineStartOffset(lineIdx)
                    val le = doc.getLineEndOffset(lineIdx)
                    val colNum = (safeOffset - ls) + 1
                    val snippet = doc.charsSequence.subSequence(ls, le).toString().trim().take(180)
                    val repoRel = if (absPath.startsWith("$normRepoRoot/")) {
                        absPath.removePrefix("$normRepoRoot/")
                    } else {
                        null
                    }
                    matches.add(
                        mapOf(
                            "repoRelPath" to repoRel,
                            "absPath" to absPath,
                            "line" to lineNum,
                            "column" to colNum,
                            "snippet" to snippet
                        )
                    )
                    true
                })

            mapOf(
                "symbol" to symbolName,
                "references" to matches,
                "truncated" to truncated
            )
        }
    }

    private fun locatePosition(vFile: VirtualFile, line: Int, column: Int): Triple<PsiFile, Document, Int>? {
        val psiFile = PsiManager.getInstance(project).findFile(vFile) ?: return null
        val document = FileDocumentManager.getInstance().getDocument(vFile) ?: return null
        if (document.lineCount == 0) return null
        val lineIdx = (line - 1).coerceIn(0, document.lineCount - 1)
        val lineStart = document.getLineStartOffset(lineIdx)
        val lineEnd = document.getLineEndOffset(lineIdx)
        val offset = (lineStart + (column - 1).coerceAtLeast(0)).coerceIn(lineStart, lineEnd)
        return Triple(psiFile, document, offset)
    }

    private fun findTokenLeaf(psiFile: PsiFile, offset: Int): PsiElement? {
        val primary = psiFile.findElementAt(offset)
        if (primary != null && primary.text.isNotBlank()) return primary
        if (offset > 0) {
            val prev = psiFile.findElementAt(offset - 1)
            if (prev != null && prev.text.isNotBlank()) return prev
        }
        return primary
    }

    private fun resolveReferenceTarget(psiFile: PsiFile, offset: Int): PsiElement? {
        val ref = psiFile.findReferenceAt(offset) ?: if (offset > 0) psiFile.findReferenceAt(offset - 1) else null
        return ref?.resolve()
    }

    private fun collectExternalUrls(
        provider: com.intellij.lang.documentation.DocumentationProvider?,
        element: PsiElement,
        original: PsiElement
    ): List<String> {
        if (provider == null) return emptyList()
        val urls = runCatchingIde { provider.getUrlFor(element, original).orEmpty() }.getOrDefault(emptyList())
        return urls
            .map { it.trim() }
            .filter { it.startsWith("https://") || it.startsWith("http://") }
            .distinct()
            .take(4)
    }

    private fun resolveSourceLocation(el: PsiElement, normRepoRoot: String): Map<String, Any?>? {
        val nav = el.navigationElement ?: el
        val targetFile = nav.containingFile?.virtualFile ?: return null
        val docObj = FileDocumentManager.getInstance().getDocument(targetFile)
        val lines = if (docObj == null) readDocumentTextLines(targetFile) else null
        val targetLine = if (docObj != null && docObj.lineCount > 0) {
            docObj.getLineNumber(nav.textOffset.coerceIn(0, docObj.textLength)) + 1
        } else if (!lines.isNullOrEmpty()) {
            lineForOffset(lines, nav.textOffset)
        } else {
            1
        }
        val targetCol = if (docObj != null && docObj.lineCount > 0) {
            val safe = nav.textOffset.coerceIn(0, docObj.textLength)
            (safe - docObj.getLineStartOffset(targetLine - 1)) + 1
        } else {
            1
        }
        val absPath = FileUtil.toSystemIndependentName(targetFile.path)
        val repoRel = if (absPath.startsWith("$normRepoRoot/")) {
            absPath.removePrefix("$normRepoRoot/")
        } else {
            null
        }
        return mapOf(
            "repoRelPath" to repoRel,
            "absPath" to absPath,
            "line" to targetLine,
            "column" to targetCol
        )
    }

    private fun resolveAllReferenceTargets(psiFile: PsiFile, offset: Int): List<PsiElement> {
        val ref = psiFile.findReferenceAt(offset)
            ?: (if (offset > 0) psiFile.findReferenceAt(offset - 1) else null)
        if (ref != null) {
            val resolved = if (ref is PsiPolyVariantReference) {
                ref.multiResolve(false).mapNotNull { it.element }
            } else {
                listOfNotNull(ref.resolve())
            }
            if (resolved.isNotEmpty()) return resolved
        }
        // Fallback for declaration sites (e.g. `pub struct Foo`, `fn bar`) where no reference exists.
        val leaf = findTokenLeaf(psiFile, offset) ?: return emptyList()
        val named = generateSequence(leaf) { it.parent }
            .take(4)
            .filterIsInstance<PsiNamedElement>()
            .firstOrNull()
        return listOfNotNull(named)
    }

    private fun readDocumentTextLines(vFile: VirtualFile): List<String>? {
        val doc = FileDocumentManager.getInstance().getDocument(vFile)
        if (doc != null) return doc.charsSequence.toString().lines()
        return runCatchingIde { VfsUtilCore.loadText(vFile).lines() }.getOrNull()
    }

    private fun lineForOffset(lines: List<String>, offset: Int): Int {
        var remaining = offset.coerceAtLeast(0)
        for ((idx, text) in lines.withIndex()) {
            if (remaining <= text.length) return idx + 1
            remaining -= (text.length + 1)
        }
        return lines.size.coerceAtLeast(1)
    }

    private fun Map<String, Any?>.str(key: String): String? = this[key] as? String
    private fun Map<String, Any?>.int(key: String): Int? = (this[key] as? Number)?.toInt()

    internal data class DiagnosticItem(
        val line: Int,
        val startCol: Int,
        val endCol: Int,
        val severity: String,
        val message: String,
        val source: String?,
        val tags: List<String> = emptyList()
    )

    private fun classifyDiagnosticTags(info: HighlightInfo): List<String> {
        val tags = mutableListOf<String>()
        val attrName = info.type.attributesKey?.externalName?.uppercase().orEmpty()
        if (info.type == HighlightInfoType.UNUSED_SYMBOL ||
            attrName.contains("UNUSED") ||
            attrName.contains("DEAD_CODE")
        ) {
            tags.add("unnecessary")
        }
        if (info.type == HighlightInfoType.DEPRECATED ||
            info.type == HighlightInfoType.MARKED_FOR_REMOVAL ||
            attrName.contains("DEPRECATED")
        ) {
            tags.add("deprecated")
        }
        return tags
    }

    private fun classifyPsiSymbolKind(element: PsiElement): String? {
        val name = element.javaClass.simpleName.lowercase()
        return when {
            name.contains("method") -> "method"
            name.contains("function") || name.contains("funcdecl") || name.contains("ktfn") -> "function"
            name.contains("struct") -> "struct"
            name.contains("interface") -> "interface"
            name.contains("trait") -> "trait"
            name.contains("enum") -> "enum"
            name.contains("class") || name.contains("objectdeclaration") || name.contains("record") -> "class"
            name.contains("typealias") || name.contains("typespec") -> "type"
            name.contains("macro") -> "macro"
            name.contains("const") -> "constant"
            name.contains("field") || name.contains("property") -> "field"
            name.contains("moditem") || name.contains("module") || name.contains("package") -> "module"
            name.contains("variable") || name.contains("parameter") || name.contains("patident") -> "variable"
            else -> null
        }
    }

    internal data class FoldCandidate(
        val startLine: Int,
        val endLine: Int,
        val kind: String,
        val label: String?
    )

    companion object {
        private val DECL_KEYWORD_RE = Regex(
            "\\b(struct|enum|trait|impl|fn|class|interface|object|type|mod|const|static|def|fun|func|record|union|macro_rules)\\b"
        )
        private val NON_DECL_PSI_TOKENS = listOf(
            "attr", "attribute", "metaitem", "comment", "modifier", "annotation",
            "identifier", "reference", "param", "field", "file", "directory", "block"
        )
        private val DECL_PSI_TOKENS = listOf(
            "struct", "enum", "trait", "impl", "function", "method", "class",
            "interface", "object", "typealias", "const", "static", "macrodef",
            "declaration", "definition", "moditem", "typespec"
        )

        internal fun isDeclarationPsiClass(simpleName: String): Boolean {
            val lower = simpleName.lowercase()
            if (NON_DECL_PSI_TOKENS.any { it in lower }) return false
            return DECL_PSI_TOKENS.any { it in lower }
        }

        internal fun expandDeclarationEndLine(
            lines: List<String>,
            startLine: Int,
            currentEndLine: Int,
            maxScanLines: Int = 400
        ): Int {
            if (lines.isEmpty()) return startLine.coerceAtLeast(1)
            val safeStart = startLine.coerceIn(1, lines.size)
            val bestEnd = currentEndLine.coerceIn(safeStart, lines.size)
            val lastIdx = minOf(lines.size - 1, safeStart - 1 + maxScanLines)

            var inBlockComment = false
            var inString = false
            var escaped = false
            var braceDepth = 0
            var parenDepth = 0
            var bracketDepth = 0
            var sawBodyOpen = false
            var sawDeclHeader = false

            for (idx in (safeStart - 1)..lastIdx) {
                val raw = lines[idx]
                val lineNum = idx + 1
                if (!inBlockComment && !inString && braceDepth == 0 && parenDepth == 0 && bracketDepth == 0) {
                    val trimmed = raw.trim()
                    val isAttrOrComment = trimmed.isEmpty() ||
                        trimmed.startsWith("#[") ||
                        trimmed.startsWith("#![") ||
                        trimmed.startsWith("@") ||
                        trimmed.startsWith("//") ||
                        trimmed.startsWith("/*") ||
                        trimmed.startsWith("*")
                    if (!isAttrOrComment && DECL_KEYWORD_RE.containsMatchIn(trimmed)) {
                        sawDeclHeader = true
                    }
                }
                var i = 0
                while (i < raw.length) {
                    val ch = raw[i]
                    val next = if (i + 1 < raw.length) raw[i + 1] else '\u0000'
                    if (inBlockComment) {
                        if (ch == '*' && next == '/') {
                            inBlockComment = false
                            i += 2
                            continue
                        }
                        i += 1
                        continue
                    }
                    if (inString) {
                        if (escaped) {
                            escaped = false
                        } else if (ch == '\\') {
                            escaped = true
                        } else if (ch == '"') {
                            inString = false
                        }
                        i += 1
                        continue
                    }
                    if (ch == '/' && next == '/') break
                    if (ch == '/' && next == '*') {
                        inBlockComment = true
                        i += 2
                        continue
                    }
                    if (ch == '"') {
                        inString = true
                        escaped = false
                        i += 1
                        continue
                    }
                    when (ch) {
                        '(' -> parenDepth += 1
                        ')' -> if (parenDepth > 0) parenDepth -= 1
                        '[' -> bracketDepth += 1
                        ']' -> if (bracketDepth > 0) bracketDepth -= 1
                        '{' -> {
                            braceDepth += 1
                            if (parenDepth == 0 && bracketDepth == 0) sawBodyOpen = true
                        }
                        '}' -> {
                            if (braceDepth > 0) braceDepth -= 1
                            if (sawBodyOpen && braceDepth == 0 && parenDepth == 0 && bracketDepth == 0) {
                                return maxOf(bestEnd, lineNum)
                            }
                        }
                        ';' -> {
                            if (sawDeclHeader && !sawBodyOpen && braceDepth == 0 && parenDepth == 0 && bracketDepth == 0) {
                                return maxOf(bestEnd, lineNum)
                            }
                        }
                    }
                    i += 1
                }
            }

            return if (sawBodyOpen) {
                maxOf(bestEnd, lastIdx + 1)
            } else {
                bestEnd
            }
        }

        internal fun mergeDiagnostics(
            markupItems: List<DiagnosticItem>,
            syntaxItems: List<DiagnosticItem>,
            limit: Int = 200
        ): List<DiagnosticItem> {
            val out = mutableListOf<DiagnosticItem>()
            val seen = mutableSetOf<Triple<Int, Int, String>>()
            val markupErrorPos = mutableSetOf<Pair<Int, Int>>()
            val markupErrorMsg = mutableSetOf<Pair<Int, String>>()

            for (item in markupItems) {
                val key = Triple(item.line, item.startCol, item.message)
                if (!seen.add(key)) continue
                out.add(item)
                if (item.severity == "error") {
                    markupErrorPos.add(item.line to item.startCol)
                    markupErrorMsg.add(item.line to item.message.lowercase())
                }
            }
            for (item in syntaxItems) {
                if ((item.line to item.startCol) in markupErrorPos) continue
                if ((item.line to item.message.lowercase()) in markupErrorMsg) continue
                val key = Triple(item.line, item.startCol, item.message)
                if (!seen.add(key)) continue
                out.add(item)
            }
            return out
                .sortedWith(compareBy<DiagnosticItem>({ it.line }, { it.startCol }))
                .take(limit)
        }
        private val DROP_CONTAINER_RE = Regex(
            "(?is)<(script|style|iframe|object|embed|svg|math|template|form)\\b[^>]*>.*?(</\\1\\s*>|$)"
        )
        private val ANY_TAG_RE = Regex("(?s)<(/?)([a-zA-Z][a-zA-Z0-9-]*)\\b([^>]*)>")
        private val HREF_ATTR_RE = Regex("(?is)\\bhref\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))")
        private val NUMERIC_ENTITY_RE = Regex("&#(x?[0-9a-fA-F]+);")
        private val TAG_RE = Regex("(?s)<[^>]+>")
        private val WS_RE = Regex("\\s+")
        private val ALLOWED_DOC_TAGS = setOf(
            "p", "div", "span", "br", "hr", "pre", "code",
            "b", "strong", "i", "em", "u", "s", "sub", "sup",
            "ul", "ol", "li", "dl", "dt", "dd",
            "table", "thead", "tbody", "tfoot", "tr", "th", "td",
            "a", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote"
        )

        private fun escapeHtmlAttr(value: String): String =
            value
                .replace("&", "&amp;")
                .replace("\"", "&quot;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")

        private fun decodeHtmlEntities(value: String): String {
            var decoded = value
                .replace("&amp;", "&", ignoreCase = true)
                .replace("&lt;", "<", ignoreCase = true)
                .replace("&gt;", ">", ignoreCase = true)
                .replace("&quot;", "\"", ignoreCase = true)
                .replace("&#39;", "'")
                .replace("&apos;", "'", ignoreCase = true)
                .replace("&nbsp;", " ", ignoreCase = true)
            decoded = NUMERIC_ENTITY_RE.replace(decoded) { m ->
                val raw = m.groupValues[1]
                val code = if (raw.startsWith("x", ignoreCase = true)) {
                    raw.substring(1).toIntOrNull(16)
                } else {
                    raw.toIntOrNull(10)
                }
                if (code != null && code in 1..0x10FFFF) {
                    String(Character.toChars(code))
                } else {
                    ""
                }
            }
            return decoded
        }

        internal fun sanitizeDocHtml(raw: String): String {
            val withoutContainers = DROP_CONTAINER_RE.replace(raw, "")
            val sanitized = ANY_TAG_RE.replace(withoutContainers) { match ->
                val isClose = match.groupValues[1] == "/"
                val tag = match.groupValues[2].lowercase()
                val attrs = match.groupValues[3]
                if (tag !in ALLOWED_DOC_TAGS) {
                    ""
                } else if (isClose) {
                    "</$tag>"
                } else if (tag == "a") {
                    val hrefMatch = HREF_ATTR_RE.find(attrs)
                    val rawHref = hrefMatch?.let {
                        it.groupValues[1].ifEmpty { it.groupValues[2].ifEmpty { it.groupValues[3] } }
                    }.orEmpty()
                    val decoded = decodeHtmlEntities(rawHref)
                        .filter { it.code > 0x1f && it.code != 0x7f }
                        .trim()
                    when {
                        decoded.startsWith("psi_element://", ignoreCase = true) -> {
                            val target = decoded.substring("psi_element://".length)
                            "<a href=\"#\" data-psi-link=\"${escapeHtmlAttr(target)}\">"
                        }
                        decoded == "#" ||
                            decoded.startsWith("https://", ignoreCase = true) ||
                            decoded.startsWith("http://", ignoreCase = true) -> {
                            "<a href=\"${escapeHtmlAttr(decoded)}\">"
                        }
                        else -> "<a>"
                    }
                } else if (tag == "br" || tag == "hr") {
                    "<$tag>"
                } else {
                    "<$tag>"
                }
            }
            return sanitized.trim()
        }

        internal fun stripHtmlToPlain(raw: String): String {
            return TAG_RE.replace(raw, " ")
                .replace("&lt;", "<")
                .replace("&gt;", ">")
                .replace("&amp;", "&")
                .replace("&nbsp;", " ")
                .replace(WS_RE, " ")
                .trim()
        }

        internal fun classifyFoldKind(psiSimpleName: String, headerText: String): String {
            val lowerPsi = psiSimpleName.lowercase()
            val head = headerText.trimStart('}').trim()
            return when {
                "import" in lowerPsi || head.startsWith("import ") || head.startsWith("use ") -> "imports"
                "comment" in lowerPsi || head.startsWith("/*") || head.startsWith("//") -> "comment"
                "class" in lowerPsi || "interface" in lowerPsi || "object" in lowerPsi || "enum" in lowerPsi || "struct" in lowerPsi -> "class"
                "method" in lowerPsi || "function" in lowerPsi || "lambda" in lowerPsi -> "function"
                Regex("^(if|else|for|while|switch|when|try|catch|finally|match|do)\\b").containsMatchIn(head) -> "control"
                Regex("^(class|interface|struct|enum|object|trait)\\b").containsMatchIn(head) -> "class"
                Regex("^(fun|func|fn|def|public|private|protected|suspend|override)\\b").containsMatchIn(head) -> "function"
                else -> "block"
            }
        }

        private fun priorityOf(kind: String): Int = when (kind) {
            "imports" -> 5
            "class", "function" -> 4
            "control" -> 3
            "block" -> 2
            "comment" -> 1
            else -> 0
        }

        internal fun dedupAndSortFolds(candidates: List<FoldCandidate>): List<FoldCandidate> {
            val best = sortedMapOf<Int, FoldCandidate>()
            for (c in candidates) {
                if (c.startLine <= 0 || c.endLine <= c.startLine) continue
                val existing = best[c.startLine]
                if (existing == null) {
                    best[c.startLine] = c
                } else {
                    val pNew = priorityOf(c.kind)
                    val pOld = priorityOf(existing.kind)
                    val spanNew = c.endLine - c.startLine
                    val spanOld = existing.endLine - existing.startLine
                    val bestEnd = maxOf(c.endLine, existing.endLine)
                    val pickNewMeta = pNew > pOld || (pNew == pOld && spanNew > spanOld)
                    val bestKind = if (pickNewMeta) c.kind else existing.kind
                    val bestLabel = if (pickNewMeta) c.label else existing.label
                    if (bestEnd != existing.endLine || pickNewMeta) {
                        best[c.startLine] = FoldCandidate(c.startLine, bestEnd, bestKind, bestLabel)
                    }
                }
            }
            return best.values.toList()
        }
    }
}
