package com.yzlin499.idemcp

import com.intellij.mcpserver.McpToolset
import com.intellij.mcpserver.annotations.McpDescription
import com.intellij.mcpserver.annotations.McpTool
import com.intellij.mcpserver.projectOrNull
import com.intellij.openapi.application.ApplicationInfo
import com.intellij.openapi.application.EDT
import com.intellij.openapi.application.readAction
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.util.TextRange
import com.intellij.openapi.util.io.FileUtil
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.withContext
import java.time.Instant
import kotlin.coroutines.cancellation.CancellationException

/**
 * 由 IDE 内置 MCP 服务器（`com.intellij.mcpServer`）反射发现的工具集。
 *
 * 设计要点：
 * - 本类不注册任何 UI（无 action / tool window / 设置页），IDE 界面上看不到它，
 *   只有在 MCP 客户端调用工具时才会被拉起执行。
 * - 工具方法一律 `suspend fun` + `@McpTool`，参数用 `@McpDescription` 描述；
 *   框架自动生成 input schema 并注入调用上下文。
 * - 返回值是一段 JSON 文本，带 `signature` 字段：活动文件 / 光标 / 选区 / 选中文本
 *   只要没变，签名就不变，调用方据此做“变了才注入”的去重。
 * - 以后加新工具（别的领域）直接在本类（或另建同类）里加 `@McpTool` 方法即可，
 *   工具名前缀保持 `ide_`。
 */
@Suppress("unused", "FunctionName")
class IdeToolsToolset : McpToolset {

    /**
     * IDE 设置里的 MCP 工具过滤器有三种模式：DIRECT / VIA_ROUTER / DIRECT_WITH_ROUTER_ENABLED。
     * VIA_ROUTER 下，`tools/list` 只暴露“路由工具”和 [alwaysIncluded] 的工具集，
     * 于是默认（experimental）的工具集只能通过 `execute_tool` 命令串调用，不会出现在工具列表里。
     * 这里显式声明“稳定 + 始终纳入”，让这两个工具在路由模式下也能被直接看到 / 直接调用。
     */
    override fun isExperimental(): Boolean = false

    override fun alwaysIncluded(): Boolean = true

    @McpTool
    @McpDescription(
        """
        Returns what the user is looking at right now in the IDE: the active file, the caret
        position (1-based line/column), the selection range and (optionally) the selected text.

        Use this instead of asking the user to copy/paste code they already have selected.

        The result contains a stable `signature` field. It changes only when the active file,
        caret, selection, selected text or dirty flag actually change, so a client can call this
        tool before every turn and inject the context only when the signature differs.

        Return shape (JSON):
        {
          "ok": true,
          "ide": "JetBrains Rider 2026.2.1",
          "timestamp": "<ISO-8601>",
          "signature": "<short hash>",
          "project": { "name": "...", "path": "..." },
          "file": { "path": "...", "projectRelativePath": "...", "name": "...", "dirty": false },
          "caret": { "line": 13, "column": 5, "offset": 523 },
          "selection": { "present": true, "startLine": 10, "endLine": 12,
                         "startColumn": 3, "endColumn": 9, "chars": 128,
                         "truncated": false, "text": "..." },
          "openEditors": 4
        }
        When there is no active text editor, `editor` is null and `reason` explains why.
        """
    )
    suspend fun ide_get_editor_state(
        @McpDescription("Include the selected text in the result. Defaults to true.")
        includeSelectionText: Boolean = true,
        @McpDescription("Maximum number of characters of selected text to include. Defaults to 4000.")
        maxSelectionChars: Int = 4000,
    ): String {
        val preferred = preferredProject()
        val budget = maxSelectionChars.coerceIn(0, 200_000)
        return onEdt { editorStateJson(preferred, includeSelectionText, budget) }
    }

    @McpTool
    @McpDescription(
        """
        Lists the files currently open in editor tabs, plus which one is active.

        Return shape (JSON):
        { "ok": true, "project": {...}, "activeFilePath": "...", "files": ["...", "..."] }
        Paths are absolute; `projectRelativePaths` is provided alongside so clients can shorten them.
        """
    )
    suspend fun ide_list_open_files(
        @McpDescription("Maximum number of files to list. Defaults to 200.")
        maxFiles: Int = 200,
    ): String {
        val preferred = preferredProject()
        val limit = maxFiles.coerceIn(1, 5000)
        return onEdt { openFilesJson(preferred, limit) }
    }

    // ---------------------------------------------------------------- internals

    private suspend fun preferredProject(): Project? = try {
        currentCoroutineContext().projectOrNull
    } catch (e: CancellationException) {
        throw e
    } catch (_: Throwable) {
        null
    }

    private suspend fun onEdt(block: () -> String): String =
        withContext(Dispatchers.EDT) {
            readAction { block() }
        }

    private fun pickProject(preferred: Project?): Project? {
        val open = ProjectManager.getInstance().openProjects
        if (preferred != null && preferred.isOpen && !preferred.isDefault) {
            if (FileEditorManager.getInstance(preferred).selectedTextEditor != null) return preferred
        }
        open.firstOrNull { FileEditorManager.getInstance(it).selectedTextEditor != null }?.let { return it }
        if (preferred != null && preferred.isOpen && !preferred.isDefault) return preferred
        return open.firstOrNull { !it.isDefault } ?: open.firstOrNull()
    }

    private fun editorStateJson(project0: Project?, includeText: Boolean, maxChars: Int): String {
        val project = pickProject(project0)
        val sb = StringBuilder(768)
        sb.append('{')
        sb.append("\"ok\":true")
        sb.append(",\"ide\":").append(JsonText.str(ideVersion()))
        sb.append(",\"timestamp\":").append(JsonText.str(Instant.now().toString()))
        if (project == null) {
            sb.append(",\"project\":null,\"editor\":null")
            sb.append(",\"reason\":").append(JsonText.str("no open project in this IDE instance"))
            sb.append('}')
            return sb.toString()
        }
        appendProject(sb, project)

        val fem = FileEditorManager.getInstance(project)
        val editor: Editor? = fem.selectedTextEditor
        if (editor == null) {
            sb.append(",\"editor\":null")
            sb.append(",\"openEditors\":").append(fem.openFiles.size)
            sb.append(",\"reason\":").append(
                JsonText.str("no active text editor in project '${project.name}'")
            )
            sb.append('}')
            return sb.toString()
        }

        val doc = editor.document
        val file = FileDocumentManager.getInstance().getFile(doc)
        val filePath = file?.path
        val basePath = project.basePath
        val relativePath = if (filePath != null && basePath != null) {
            FileUtil.getRelativePath(basePath, filePath, '/')
        } else {
            null
        }
        val dirty = FileDocumentManager.getInstance().isDocumentUnsaved(doc)

        val textLength = doc.textLength
        val caretOffset = editor.caretModel.offset.coerceIn(0, textLength)
        val caretPos = editor.offsetToLogicalPosition(caretOffset)

        val selectionModel = editor.selectionModel
        val hasSelection = selectionModel.hasSelection()
        val selStart = if (hasSelection) selectionModel.selectionStart.coerceIn(0, textLength) else caretOffset
        val selEnd = if (hasSelection) selectionModel.selectionEnd.coerceIn(0, textLength) else caretOffset
        val selected = if (hasSelection && selEnd > selStart) doc.getText(TextRange(selStart, selEnd)) else ""
        val startLine = doc.getLineNumber(selStart)
        val endLine = doc.getLineNumber(selEnd)
        val startColumn = selStart - doc.getLineStartOffset(startLine)
        val endColumn = selEnd - doc.getLineStartOffset(endLine)

        sb.append(",\"signature\":").append(
            JsonText.str(
                JsonText.signature(
                    ideVersion(),
                    project.name,
                    filePath ?: "",
                    caretOffset.toString(),
                    selStart.toString(),
                    selEnd.toString(),
                    dirty.toString(),
                    selected,
                )
            )
        )
        sb.append(",\"file\":{")
        sb.append("\"path\":").append(JsonText.str(filePath))
        sb.append(",\"projectRelativePath\":").append(JsonText.str(relativePath))
        sb.append(",\"name\":").append(JsonText.str(file?.name))
        sb.append(",\"dirty\":").append(JsonText.raw(dirty))
        sb.append('}')

        sb.append(",\"caret\":{")
        sb.append("\"line\":").append(caretPos.line + 1)
        sb.append(",\"column\":").append(caretPos.column + 1)
        sb.append(",\"offset\":").append(caretOffset)
        sb.append('}')

        val text = if (includeText) selected.take(maxChars) else ""
        sb.append(",\"selection\":{")
        sb.append("\"present\":").append(JsonText.raw(hasSelection))
        sb.append(",\"startLine\":").append(startLine + 1)
        sb.append(",\"endLine\":").append(endLine + 1)
        sb.append(",\"startColumn\":").append(startColumn + 1)
        sb.append(",\"endColumn\":").append(endColumn + 1)
        sb.append(",\"chars\":").append(selected.length)
        sb.append(",\"truncated\":").append(JsonText.raw(includeText && selected.length > maxChars))
        if (includeText) sb.append(",\"text\":").append(JsonText.str(text))
        sb.append('}')
        sb.append(",\"openEditors\":").append(fem.openFiles.size)
        sb.append('}')
        return sb.toString()
    }

    private fun openFilesJson(project0: Project?, limit: Int): String {
        val project = pickProject(project0)
        val sb = StringBuilder(256)
        sb.append('{')
        sb.append("\"ok\":true")
        sb.append(",\"ide\":").append(JsonText.str(ideVersion()))
        if (project == null) {
            sb.append(",\"project\":null,\"files\":[]")
            sb.append(",\"reason\":").append(JsonText.str("no open project in this IDE instance"))
            sb.append('}')
            return sb.toString()
        }
        appendProject(sb, project)
        val fem = FileEditorManager.getInstance(project)
        val basePath = project.basePath
        val active = fem.selectedTextEditor?.let { FileDocumentManager.getInstance().getFile(it.document)?.path }
        val files = fem.openFiles
        sb.append(",\"activeFilePath\":").append(JsonText.str(active))
        sb.append(",\"files\":[")
        var emitted = 0
        for (vf in files) {
            if (emitted >= limit) break
            if (emitted > 0) sb.append(',')
            sb.append(JsonText.str(vf.path))
            emitted++
        }
        sb.append(']')
        sb.append(",\"projectRelativePaths\":[")
        emitted = 0
        for (vf in files) {
            if (emitted >= limit) break
            if (emitted > 0) sb.append(',')
            val rel = if (basePath != null) FileUtil.getRelativePath(basePath, vf.path, '/') else null
            sb.append(JsonText.str(rel))
            emitted++
        }
        sb.append(']')
        sb.append(",\"truncated\":").append(JsonText.raw(files.size > limit))
        sb.append('}')
        return sb.toString()
    }

    private fun appendProject(sb: StringBuilder, project: Project) {
        sb.append(",\"project\":{")
        sb.append("\"name\":").append(JsonText.str(project.name))
        sb.append(",\"path\":").append(JsonText.str(project.basePath))
        sb.append('}')
    }

    private fun ideVersion(): String = try {
        val info = ApplicationInfo.getInstance()
        val version = info.fullVersion
        "JetBrains $version"
    } catch (_: Throwable) {
        "JetBrains IDE"
    }
}
