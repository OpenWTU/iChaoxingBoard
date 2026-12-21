package cn.openwtu.ichaoxingboard.update

import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.file.Files
import java.util.zip.ZipInputStream

/**
 * 安全 ZIP 解压器：
 * - 拒绝绝对路径、反斜杠、`..` 路径穿越、NUL 字符；
 * - 扫描 ZIP Central Directory 的 Unix 权限位，拒绝符号链接（0xA000）；
 * - 校验解压后真实 canonical 路径必须严格位于目标目录内；
 * - 强制限制文件数量与累计解压字节数，防御 ZIP 炸弹；
 * - 解压完成后校验运行时必需文件布局（main.js、data/font_map_table.json、web/index.html）。
 */
object SafeZipExtractor {
    private const val CENTRAL_DIR_SIGNATURE = 0x02014b50
    private const val UNIX_FILE_TYPE_MASK = 0xF000
    private const val UNIX_SYMLINK_MODE = 0xA000

    fun isSafeEntryName(rawName: String): Boolean {
        if (rawName.isEmpty()) return false
        if (rawName.indexOf('\u0000') >= 0) return false
        if (rawName.startsWith("/") || rawName.startsWith("\\")) return false
        if (rawName.contains("\\")) return false
        if (rawName.length >= 2 && rawName[1] == ':') return false
        val segments = rawName.split('/')
        for (seg in segments) {
            if (seg == "..") return false
        }
        return true
    }

    /**
     * 扫描 ZIP Central Directory，检测是否包含 Unix 符号链接条目。
     * 标准 java.util.zip.ZipInputStream 不暴露 externalFileAttributes，因此单独做快速二进制扫描。
     */
    fun containsUnixSymlink(zipFile: File): Boolean {
        RandomAccessFile(zipFile, "r").use { raf ->
            val len = raf.length()
            if (len < 22) return false
            val searchLen = minOf(len, 65_557L).toInt()
            val tail = ByteArray(searchLen)
            raf.seek(len - searchLen)
            raf.readFully(tail)

            var eocdOffset = -1
            for (i in searchLen - 22 downTo 0) {
                if (tail[i] == 0x50.toByte() &&
                    tail[i + 1] == 0x4b.toByte() &&
                    tail[i + 2] == 0x05.toByte() &&
                    tail[i + 3] == 0x06.toByte()
                ) {
                    eocdOffset = i
                    break
                }
            }
            if (eocdOffset < 0) return false

            val eocdBuf = ByteBuffer.wrap(tail, eocdOffset, 22).order(ByteOrder.LITTLE_ENDIAN)
            val totalEntries = eocdBuf.getShort(10).toInt() and 0xFFFF
            val cdSize = eocdBuf.getInt(12).toLong() and 0xFFFFFFFFL
            val cdOffset = eocdBuf.getInt(16).toLong() and 0xFFFFFFFFL
            if (cdOffset < 0 || cdSize <= 0 || cdOffset + cdSize > len) return false

            raf.seek(cdOffset)
            var remaining = cdSize
            var count = 0
            val headerBytes = ByteArray(46)
            while (remaining >= 46 && count < totalEntries) {
                raf.readFully(headerBytes)
                val hdr = ByteBuffer.wrap(headerBytes).order(ByteOrder.LITTLE_ENDIAN)
                if (hdr.getInt(0) != CENTRAL_DIR_SIGNATURE) break
                val nameLen = hdr.getShort(28).toInt() and 0xFFFF
                val extraLen = hdr.getShort(30).toInt() and 0xFFFF
                val commentLen = hdr.getShort(32).toInt() and 0xFFFF
                val externalAttr = hdr.getInt(38)
                val unixMode = (externalAttr ushr 16) and 0xFFFF
                if ((unixMode and UNIX_FILE_TYPE_MASK) == UNIX_SYMLINK_MODE) {
                    return true
                }
                val skip = (nameLen + extraLen + commentLen).toLong()
                raf.skipBytes(skip.toInt())
                remaining -= (46L + skip)
                count++
            }
        }
        return false
    }

    fun extract(
        zipFile: File,
        destDir: File,
        maxEntries: Int = UpdateConfig.MAX_ZIP_ENTRIES,
        maxTotalBytes: Long = UpdateConfig.MAX_ZIP_UNCOMPRESSED_BYTES,
    ) {
        require(zipFile.isFile) { "ZIP 文件不存在：${zipFile.name}" }
        if (containsUnixSymlink(zipFile)) {
            throw SecurityException("ZIP 包含禁止的符号链接条目")
        }

        if (destDir.exists()) {
            destDir.deleteRecursively()
        }
        if (!destDir.mkdirs()) {
            throw IllegalStateException("无法创建解压目录：${destDir.absolutePath}")
        }

        val canonicalDest = destDir.canonicalPath
        val destPrefix = if (canonicalDest.endsWith(File.separator)) canonicalDest else canonicalDest + File.separator
        var entryCount = 0
        var totalBytes = 0L
        val buffer = ByteArray(32 * 1024)

        try {
            ZipInputStream(BufferedInputStream(FileInputStream(zipFile))).use { zis ->
                while (true) {
                    val entry = zis.nextEntry ?: break
                    entryCount++
                    if (entryCount > maxEntries) {
                        throw SecurityException("ZIP 文件数量超过上限（$maxEntries）")
                    }
                    val entryName = entry.name
                    if (!isSafeEntryName(entryName)) {
                        throw SecurityException("ZIP 包含非法路径：$entryName")
                    }

                    val outFile = File(destDir, entryName)
                    val canonicalOut = outFile.canonicalPath
                    if (canonicalOut != canonicalDest && !canonicalOut.startsWith(destPrefix)) {
                        throw SecurityException("ZIP 路径越界：$entryName")
                    }

                    if (entry.isDirectory) {
                        if (!outFile.exists() && !outFile.mkdirs()) {
                            throw IllegalStateException("无法创建目录：$entryName")
                        }
                    } else {
                        val parent = outFile.parentFile
                        if (parent != null && !parent.exists() && !parent.mkdirs()) {
                            throw IllegalStateException("无法创建父目录：$entryName")
                        }
                        if (Files.isSymbolicLink(outFile.toPath())) {
                            throw SecurityException("目标路径为符号链接：$entryName")
                        }
                        FileOutputStream(outFile).use { fos ->
                            while (true) {
                                val read = zis.read(buffer)
                                if (read <= 0) break
                                totalBytes += read
                                if (totalBytes > maxTotalBytes) {
                                    throw SecurityException("ZIP 解压总大小超过上限（$maxTotalBytes 字节）")
                                }
                                fos.write(buffer, 0, read)
                            }
                        }
                    }
                    zis.closeEntry()
                }
            }
        } catch (err: Throwable) {
            destDir.deleteRecursively()
            throw err
        }
    }

    /** 校验运行时目录是否具备完整可启动布局（兼容 main.js 相对路径加载 font_map_table.json）。 */
    fun validateRuntimeLayout(runtimeDir: File): Boolean {
        val mainJs = File(runtimeDir, "main.js")
        val fontMap = File(runtimeDir, "data/font_map_table.json")
        val webIndex = File(runtimeDir, "web/index.html")
        return mainJs.isFile && mainJs.length() > 0L &&
            fontMap.isFile && fontMap.length() > 0L &&
            webIndex.isFile && webIndex.length() > 0L
    }
}
