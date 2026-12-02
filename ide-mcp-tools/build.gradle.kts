plugins {
    kotlin("jvm") version "2.4.20"
    id("org.jetbrains.intellij.platform") version "2.9.0"
}

group = "com.yzlin499"
version = providers.gradleProperty("pluginVersion").get()

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        local(providers.gradleProperty("platformLocalPath").get())
        // 官方 MCP Server 插件（Rider 内置，ID com.intellij.mcpServer）
        bundledPlugin("com.intellij.mcpServer")
    }
}

kotlin {
    jvmToolchain(21)
}

intellijPlatform {
    buildSearchableOptions = false
    instrumentCode = false


    pluginConfiguration {
        id = "com.yzlin499.ide-mcp"
        name = "IDE MCP Tools"
        version = providers.gradleProperty("pluginVersion").get()

        description = """
            <p>Contributes additional MCP tools to the IDE's built-in MCP Server
            (<code>com.intellij.mcpServer</code>), so any MCP client (Claude Code, Codex,
            DeepSeek Harness, ...) can read the current editor state.</p>
            <p>No UI, no tool window, no action: the plugin is discovered through the
            <code>mcpServer.mcpToolset</code> extension point and only wakes up when a tool is called.</p>
            <p>Tools:</p>
            <ul>
              <li><code>ide_get_editor_state</code> — active file, caret line/column, selection range,
                  selected text, dirty flag, plus a stable <code>signature</code> for change detection.</li>
              <li><code>ide_list_open_files</code> — open editors plus the active one.</li>
            </ul>
        """.trimIndent()

        vendor {
            name = "yzlin499"
        }
    }
}
