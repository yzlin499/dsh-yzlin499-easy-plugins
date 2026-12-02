package com.yzlin499.idemcp

import java.security.MessageDigest

/**
 * 极简 JSON 文本拼装工具。
 *
 * 这里刻意不引入 kotlinx-serialization：工具返回值本来就是一段 JSON 文本，
 * 手拼 + 转义足够，也避免给插件增加运行时依赖（依赖越少，越不容易随 IDE 升级断掉）。
 */
internal object JsonText {

    /** 把任意字符串安全地转成 JSON 字符串字面量；null 输出 null。 */
    fun str(value: String?): String {
        if (value == null) return "null"
        val sb = StringBuilder(value.length + 16)
        sb.append('"')
        for (c in value) {
            when (c) {
                '\\' -> sb.append("\\\\")
                '"' -> sb.append("\\\"")
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                '\b' -> sb.append("\\b")
                '\u000C' -> sb.append("\\f")
                else -> if (c < ' ') sb.append("\\u").append(String.format("%04x", c.code)) else sb.append(c)
            }
        }
        sb.append('"')
        return sb.toString()
    }

    /** 布尔 / 数字 / null 原样输出。 */
    fun raw(value: Any?): String = when (value) {
        null -> "null"
        is Boolean -> if (value) "true" else "false"
        is Number -> value.toString()
        else -> str(value.toString())
    }

    /**
     * 计算“状态签名”：只有活动文件、光标、选区、选中文本、脏标记真的变了，
     * 签名才会变。调用方（DSH 侧）用它去重，避免把同一段上下文反复注入。
     */
    fun signature(vararg parts: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
        for (part in parts) {
            digest.update(part.toByteArray(Charsets.UTF_8))
            digest.update(0)
        }
        val hash = digest.digest()
        val hex = StringBuilder(16)
        for (i in 0 until 8) {
            val b = hash[i].toInt() and 0xFF
            if (b < 16) hex.append('0')
            hex.append(b.toString(16))
        }
        return hex.toString()
    }
}
