package cn.openwtu.ichaoxingboard.update

import android.content.res.AssetManager
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

data class RuntimeDescriptor(
    val version: String,
    val versionCode: Long,
    val build: String,
    val apiLevel: Int,
    val dir: File,
    val isSeed: Boolean,
)

data class RuntimePointer(
    val activeVersion: String = UpdateConfig.SEED_RUNTIME_VERSION,
    val previousVersion: String? = null,
    val seedVersion: String = UpdateConfig.SEED_RUNTIME_VERSION,
    val seedShellVersionCode: Long = 0L,
    val stagedVersion: String? = null,
    val trialVersion: String? = null,
    val trialPreviousVersion: String? = null,
    val trialBackupDir: String? = null,
    val blacklistedVersions: Set<String> = emptySet(),
    val lastRollbackReason: String? = null,
)

data class BootSelection(
    val runtime: RuntimeDescriptor,
    val isTrial: Boolean,
    val autoRolledBackVersion: String? = null,
    val autoRollbackReason: String? = null,
)

/**
 * 运行时版本存储与切换管理器：
 * - `filesDir/runtime/versions/<version>/` 存放完整运行时（main.js、data/font_map_table.json、web/、runtime-meta.json）
 * - `filesDir/runtime/pointer.json` 原子记录 active/previous/seed/staged/trial/blacklist
 * - `filesDir/runtime/staging-<version>/` 暂存解压目录
 * - `filesDir/runtime-backups/<oldVersion>-<ts>/` 存放切换前 study.db* 备份（保留最近 2 份）
 */
class RuntimeStore(private val filesDir: File) {
    val runtimeRootDir: File = File(filesDir, "runtime")
    val versionsDir: File = File(runtimeRootDir, "versions")
    val backupsDir: File = File(filesDir, "runtime-backups")
    val pointerFile: File = File(runtimeRootDir, "pointer.json")

    /** 多个 RuntimeStore 实例（NodeService 与 UpdateManager）共享同一把锁，避免 pointer.json 并发丢更新。 */
    private val lock = SHARED_LOCK

    fun versionDir(version: String): File = File(versionsDir, version)

    fun stagingDir(version: String): File = File(runtimeRootDir, "staging-$version")

    fun loadPointer(): RuntimePointer = synchronized(lock) {
        if (!pointerFile.isFile) return@synchronized RuntimePointer()
        return@synchronized try {
            val json = JSONObject(pointerFile.readText(Charsets.UTF_8))
            val blacklist = LinkedHashSet<String>()
            val arr = json.optJSONArray("blacklistedVersions")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    if (arr.isNull(i)) continue
                    val v = arr.optString(i, "").trim()
                    // Android org.json 对 JSONObject.NULL 调 optString 会得到字面量 "null"，需过滤并自愈旧指针。
                    if (v.isNotEmpty() && v != "null") blacklist.add(v)
                }
            }
            fun nullableString(key: String): String? {
                if (!json.has(key) || json.isNull(key)) return null
                return json.optString(key, "").trim().ifBlank { null }?.takeUnless { it == "null" }
            }
            RuntimePointer(
                activeVersion = json.optString("activeVersion", UpdateConfig.SEED_RUNTIME_VERSION).ifBlank { UpdateConfig.SEED_RUNTIME_VERSION },
                previousVersion = nullableString("previousVersion"),
                seedVersion = json.optString("seedVersion", UpdateConfig.SEED_RUNTIME_VERSION).ifBlank { UpdateConfig.SEED_RUNTIME_VERSION },
                seedShellVersionCode = json.optLong("seedShellVersionCode", 0L),
                stagedVersion = nullableString("stagedVersion"),
                trialVersion = nullableString("trialVersion"),
                trialPreviousVersion = nullableString("trialPreviousVersion"),
                trialBackupDir = nullableString("trialBackupDir"),
                blacklistedVersions = blacklist,
                // 同时清理旧版 Android org.json 把 trialVersion=JSONObject.NULL 读成 "null" 时生成的伪回滚原因。
                lastRollbackReason = nullableString("lastRollbackReason")?.takeUnless { it.contains("运行时 null") },
            )
        } catch (_: Throwable) {
            RuntimePointer()
        }
    }

    fun savePointer(pointer: RuntimePointer) = synchronized(lock) {
        runtimeRootDir.mkdirs()
        val json = JSONObject().apply {
            put("activeVersion", pointer.activeVersion)
            put("previousVersion", pointer.previousVersion ?: JSONObject.NULL)
            put("seedVersion", pointer.seedVersion)
            put("seedShellVersionCode", pointer.seedShellVersionCode)
            put("stagedVersion", pointer.stagedVersion ?: JSONObject.NULL)
            put("trialVersion", pointer.trialVersion ?: JSONObject.NULL)
            put("trialPreviousVersion", pointer.trialPreviousVersion ?: JSONObject.NULL)
            put("trialBackupDir", pointer.trialBackupDir ?: JSONObject.NULL)
            put("blacklistedVersions", JSONArray(pointer.blacklistedVersions.toList()))
            put("lastRollbackReason", pointer.lastRollbackReason ?: JSONObject.NULL)
        }
        atomicWriteText(pointerFile, json.toString(2))
    }

    /**
     * 仅在 seed 缺失、损坏或 APK 壳版本升级时从 assets 复制内置 seed 运行时，
     * 避免每次冷启动都全量覆盖磁盘文件；不会覆盖已安装的更高版本 active 运行时。
     */
    fun ensureSeedInstalled(assets: AssetManager, shellVersionCode: Long) = synchronized(lock) {
        runtimeRootDir.mkdirs()
        versionsDir.mkdirs()
        val pointer = loadPointer()
        val seedMeta = readAssetSeedMeta(assets)
        val seedVersion = seedMeta.version
        val targetSeedDir = versionDir(seedVersion)
        val needRefresh = !SafeZipExtractor.validateRuntimeLayout(targetSeedDir) ||
            pointer.seedShellVersionCode != shellVersionCode ||
            pointer.seedVersion != seedVersion

        if (needRefresh) {
            val tmpDir = File(runtimeRootDir, "staging-seed-${System.currentTimeMillis()}")
            try {
                tmpDir.deleteRecursively()
                copyAssetFolder(assets, "nodejs-project", tmpDir)
                writeRuntimeMeta(tmpDir, seedMeta)
                if (!SafeZipExtractor.validateRuntimeLayout(tmpDir)) {
                    throw IllegalStateException("APK 内置 seed 运行时缺少必需文件（main.js / font_map_table.json / web/index.html）")
                }
                replaceDirectoryAtomically(tmpDir, targetSeedDir)
            } finally {
                tmpDir.deleteRecursively()
            }

            val updatedActive = if (!SafeZipExtractor.validateRuntimeLayout(versionDir(pointer.activeVersion))) {
                seedVersion
            } else {
                pointer.activeVersion
            }
            savePointer(
                pointer.copy(
                    activeVersion = updatedActive,
                    seedVersion = seedVersion,
                    seedShellVersionCode = shellVersionCode,
                )
            )
        }
    }

    /** 将已验签且通过 SHA-256 校验的运行时 ZIP 解压至 staging 并登记为 stagedVersion。 */
    fun stageRuntimeZip(zipFile: File, manifest: RuntimeManifest): File = synchronized(lock) {
        runtimeRootDir.mkdirs()
        versionsDir.mkdirs()
        val rt = manifest.runtime
        val stageDir = stagingDir(rt.version)
        val finalDir = versionDir(rt.version)

        try {
            SafeZipExtractor.extract(zipFile, stageDir)
            if (!SafeZipExtractor.validateRuntimeLayout(stageDir)) {
                throw IllegalStateException("运行时包结构不完整，缺少 main.js / data/font_map_table.json / web/index.html")
            }
            writeRuntimeMeta(
                stageDir,
                RuntimeDescriptor(
                    version = rt.version,
                    versionCode = rt.versionCode,
                    build = rt.build,
                    apiLevel = rt.apiLevel,
                    dir = stageDir,
                    isSeed = false,
                ),
            )
            replaceDirectoryAtomically(stageDir, finalDir)
        } finally {
            stageDir.deleteRecursively()
        }

        val current = loadPointer()
        savePointer(current.copy(stagedVersion = rt.version))
        finalDir
    }

    /**
     * 冷启动时决定本次要启动的运行时：
     * 1. 若上次处于 trial 状态且未完成健康检查（说明崩溃/被杀），先自动回滚并加入黑名单；
     * 2. 若存在合法的 stagedVersion，先备份 study.db*，再切换 active=staged、标记 trial；
     * 3. 严格按 `active -> previous -> seed` 顺序挑选可用版本。
     */
    fun prepareBootRuntime(dataDir: File): BootSelection = synchronized(lock) {
        var pointer = loadPointer()
        var rolledBackVersion: String? = null
        var rollbackReason: String? = null

        if (pointer.trialVersion != null) {
            val failedVersion = pointer.trialVersion
            rolledBackVersion = failedVersion
            rollbackReason = "运行时 $failedVersion 上次启动未通过健康检查，已自动回滚"
            pointer = performRollbackLocked(pointer, dataDir, rollbackReason)
        }

        var isTrial = false
        val staged = pointer.stagedVersion
        if (staged != null && !pointer.blacklistedVersions.contains(staged)) {
            val stagedDir = versionDir(staged)
            if (SafeZipExtractor.validateRuntimeLayout(stagedDir)) {
                val backupName = backupDatabaseLocked(dataDir, pointer.activeVersion)
                val oldActive = pointer.activeVersion
                pointer = pointer.copy(
                    activeVersion = staged,
                    previousVersion = if (oldActive != staged) oldActive else pointer.previousVersion,
                    stagedVersion = null,
                    trialVersion = staged,
                    trialPreviousVersion = oldActive,
                    trialBackupDir = backupName,
                    lastRollbackReason = null,
                )
                savePointer(pointer)
                isTrial = true
            } else {
                pointer = pointer.copy(stagedVersion = null)
                savePointer(pointer)
            }
        }

        val candidates = listOfNotNull(
            pointer.activeVersion,
            pointer.previousVersion,
            pointer.seedVersion,
        ).distinct()

        for (candidate in candidates) {
            val dir = versionDir(candidate)
            if (SafeZipExtractor.validateRuntimeLayout(dir)) {
                val descriptor = readRuntimeMeta(dir, candidate, isSeed = (candidate == pointer.seedVersion))
                if (candidate != pointer.activeVersion) {
                    savePointer(pointer.copy(activeVersion = candidate))
                }
                return@synchronized BootSelection(
                    runtime = descriptor,
                    isTrial = isTrial && candidate == pointer.trialVersion,
                    autoRolledBackVersion = rolledBackVersion,
                    autoRollbackReason = rollbackReason,
                )
            }
        }

        throw IllegalStateException("未找到可用的运行时版本（active/previous/seed 均不可用）")
    }

    /** 试运行健康检查通过：清除 trial 标记并清理多余旧版本（仅保留 active/previous/seed）。 */
    fun markTrialHealthy(version: String) = synchronized(lock) {
        val pointer = loadPointer()
        if (pointer.trialVersion == version) {
            val updated = pointer.copy(
                trialVersion = null,
                trialPreviousVersion = null,
                trialBackupDir = null,
            )
            savePointer(updated)
            cleanupUnusedVersionsLocked(updated)
        }
    }

    /** 试运行健康检查超时/失败或 Node 异常退出时主动触发回滚。 */
    fun rollbackTrial(dataDir: File, reason: String): Boolean = synchronized(lock) {
        val pointer = loadPointer()
        if (pointer.trialVersion == null) return@synchronized false
        performRollbackLocked(pointer, dataDir, reason)
        true
    }

    fun getActiveDescriptor(): RuntimeDescriptor? = synchronized(lock) {
        val pointer = loadPointer()
        val dir = versionDir(pointer.activeVersion)
        if (!SafeZipExtractor.validateRuntimeLayout(dir)) return@synchronized null
        readRuntimeMeta(dir, pointer.activeVersion, isSeed = (pointer.activeVersion == pointer.seedVersion))
    }

    fun getStagedDescriptor(): RuntimeDescriptor? = synchronized(lock) {
        val pointer = loadPointer()
        val staged = pointer.stagedVersion ?: return@synchronized null
        val dir = versionDir(staged)
        if (!SafeZipExtractor.validateRuntimeLayout(dir)) return@synchronized null
        readRuntimeMeta(dir, staged, isSeed = false)
    }

    private fun performRollbackLocked(
        pointer: RuntimePointer,
        dataDir: File,
        reason: String,
    ): RuntimePointer {
        val failed = pointer.trialVersion ?: return pointer
        val fallbackTarget = listOfNotNull(
            pointer.trialPreviousVersion,
            pointer.previousVersion,
            pointer.seedVersion,
        ).firstOrNull { it != failed && SafeZipExtractor.validateRuntimeLayout(versionDir(it)) }
            ?: pointer.seedVersion

        pointer.trialBackupDir?.let { backupName ->
            restoreDatabaseLocked(dataDir, File(backupsDir, backupName))
        }

        val blacklist = LinkedHashSet(pointer.blacklistedVersions)
        if (failed != pointer.seedVersion) {
            blacklist.add(failed)
        }

        val updated = pointer.copy(
            activeVersion = fallbackTarget,
            stagedVersion = if (pointer.stagedVersion == failed) null else pointer.stagedVersion,
            trialVersion = null,
            trialPreviousVersion = null,
            trialBackupDir = null,
            blacklistedVersions = blacklist,
            lastRollbackReason = reason,
        )
        savePointer(updated)
        return updated
    }

    private fun backupDatabaseLocked(dataDir: File, oldVersion: String): String? {
        val dbFiles = listOf("study.db", "study.db-wal", "study.db-shm")
            .map { File(dataDir, it) }
            .filter { it.isFile }
        if (dbFiles.isEmpty()) return null

        backupsDir.mkdirs()
        val safeVer = oldVersion.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        val backupName = "${safeVer}-${System.currentTimeMillis()}"
        val targetDir = File(backupsDir, backupName).apply { mkdirs() }
        for (file in dbFiles) {
            copyFile(file, File(targetDir, file.name))
        }
        pruneOldBackupsLocked()
        return backupName
    }

    private fun restoreDatabaseLocked(dataDir: File, backupDir: File) {
        if (!backupDir.isDirectory) return
        dataDir.mkdirs()
        // 清理当前可能损坏的 WAL/SHM 文件后再恢复备份。
        listOf("study.db-wal", "study.db-shm").forEach { File(dataDir, it).delete() }
        for (name in listOf("study.db", "study.db-wal", "study.db-shm")) {
            val src = File(backupDir, name)
            if (src.isFile) {
                copyFile(src, File(dataDir, name))
            }
        }
    }

    private fun pruneOldBackupsLocked() {
        val dirs = backupsDir.listFiles()?.filter { it.isDirectory }?.sortedByDescending { it.lastModified() } ?: return
        if (dirs.size <= UpdateConfig.MAX_DB_BACKUPS) return
        for (old in dirs.drop(UpdateConfig.MAX_DB_BACKUPS)) {
            old.deleteRecursively()
        }
    }

    private fun cleanupUnusedVersionsLocked(pointer: RuntimePointer) {
        val keep = setOfNotNull(
            pointer.activeVersion,
            pointer.previousVersion,
            pointer.seedVersion,
            pointer.stagedVersion,
        )
        val existing = versionsDir.listFiles() ?: return
        for (dir in existing) {
            if (dir.isDirectory && !keep.contains(dir.name)) {
                dir.deleteRecursively()
            }
        }
    }

    private fun readAssetSeedMeta(assets: AssetManager): RuntimeDescriptor {
        val raw = try {
            assets.open("nodejs-project/runtime-meta.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
        } catch (_: Throwable) {
            null
        }
        if (raw != null) {
            try {
                val json = JSONObject(raw)
                val version = json.optString("version", UpdateConfig.SEED_RUNTIME_VERSION).ifBlank { UpdateConfig.SEED_RUNTIME_VERSION }
                val versionCode = json.optLong("versionCode", ManifestParser.computeSemverVersionCode(version) ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE)
                val build = json.optString("build", UpdateConfig.SEED_RUNTIME_BUILD).ifBlank { UpdateConfig.SEED_RUNTIME_BUILD }
                val apiLevel = json.optInt("apiLevel", UpdateConfig.SUPPORTED_API_LEVEL)
                return RuntimeDescriptor(version, versionCode, build, apiLevel, versionDir(version), true)
            } catch (_: Throwable) {
                // fall through to default seed descriptor
            }
        }
        return RuntimeDescriptor(
            version = UpdateConfig.SEED_RUNTIME_VERSION,
            versionCode = UpdateConfig.SEED_RUNTIME_VERSION_CODE,
            build = UpdateConfig.SEED_RUNTIME_BUILD,
            apiLevel = UpdateConfig.SUPPORTED_API_LEVEL,
            dir = versionDir(UpdateConfig.SEED_RUNTIME_VERSION),
            isSeed = true,
        )
    }

    private fun readRuntimeMeta(dir: File, fallbackVersion: String, isSeed: Boolean): RuntimeDescriptor {
        val metaFile = File(dir, "runtime-meta.json")
        if (metaFile.isFile) {
            try {
                val json = JSONObject(metaFile.readText(Charsets.UTF_8))
                val version = json.optString("version", fallbackVersion).ifBlank { fallbackVersion }
                val versionCode = json.optLong("versionCode", ManifestParser.computeSemverVersionCode(version) ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE)
                val build = json.optString("build", if (isSeed) UpdateConfig.SEED_RUNTIME_BUILD else version)
                val apiLevel = json.optInt("apiLevel", UpdateConfig.SUPPORTED_API_LEVEL)
                return RuntimeDescriptor(version, versionCode, build, apiLevel, dir, isSeed)
            } catch (_: Throwable) {
                // fallback below
            }
        }
        val code = ManifestParser.computeSemverVersionCode(fallbackVersion) ?: UpdateConfig.SEED_RUNTIME_VERSION_CODE
        return RuntimeDescriptor(
            version = fallbackVersion,
            versionCode = code,
            build = if (isSeed) UpdateConfig.SEED_RUNTIME_BUILD else fallbackVersion,
            apiLevel = UpdateConfig.SUPPORTED_API_LEVEL,
            dir = dir,
            isSeed = isSeed,
        )
    }

    private fun writeRuntimeMeta(dir: File, descriptor: RuntimeDescriptor) {
        val json = JSONObject().apply {
            put("version", descriptor.version)
            put("versionCode", descriptor.versionCode)
            put("build", descriptor.build)
            put("apiLevel", descriptor.apiLevel)
            put("isSeed", descriptor.isSeed)
        }
        atomicWriteText(File(dir, "runtime-meta.json"), json.toString(2))
    }

    private fun copyAssetFolder(assets: AssetManager, assetPath: String, target: File) {
        val children = assets.list(assetPath).orEmpty()
        if (children.isEmpty()) {
            target.parentFile?.mkdirs()
            assets.open(assetPath).use { input ->
                FileOutputStream(target).use { output -> input.copyTo(output) }
            }
            return
        }
        target.mkdirs()
        for (child in children) {
            copyAssetFolder(assets, "$assetPath/$child", File(target, child))
        }
    }

    private fun replaceDirectoryAtomically(sourceDir: File, targetDir: File) {
        val oldDir = File(targetDir.parentFile, "${targetDir.name}.old-${System.currentTimeMillis()}")
        if (targetDir.exists()) {
            if (!targetDir.renameTo(oldDir)) {
                targetDir.deleteRecursively()
            }
        }
        if (!sourceDir.renameTo(targetDir)) {
            copyDirectory(sourceDir, targetDir)
            sourceDir.deleteRecursively()
        }
        if (oldDir.exists()) {
            oldDir.deleteRecursively()
        }
    }

    private fun copyDirectory(src: File, dst: File) {
        if (src.isDirectory) {
            dst.mkdirs()
            src.listFiles()?.forEach { child ->
                copyDirectory(child, File(dst, child.name))
            }
        } else {
            copyFile(src, dst)
        }
    }

    private fun copyFile(src: File, dst: File) {
        dst.parentFile?.mkdirs()
        FileInputStream(src).use { input ->
            FileOutputStream(dst).use { output -> input.copyTo(output) }
        }
    }

    private fun atomicWriteText(target: File, content: String) {
        target.parentFile?.mkdirs()
        val tmp = File(target.parentFile, "${target.name}.tmp")
        FileOutputStream(tmp).use { out ->
            out.write(content.toByteArray(Charsets.UTF_8))
            out.fd.sync()
        }
        if (!tmp.renameTo(target)) {
            target.delete()
            if (!tmp.renameTo(target)) {
                tmp.copyTo(target, overwrite = true)
                tmp.delete()
            }
        }
    }

    companion object {
        private val SHARED_LOCK = Any()
    }
}
