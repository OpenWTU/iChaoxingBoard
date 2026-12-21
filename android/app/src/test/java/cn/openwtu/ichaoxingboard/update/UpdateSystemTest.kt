package cn.openwtu.ichaoxingboard.update

import com.google.crypto.tink.subtle.Ed25519Sign
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.FileOutputStream
import java.util.Base64
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class UpdateSystemTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun ed25519VerifyPassesAndRejectsTampering() {
        val kp = Ed25519Sign.KeyPair.newKeyPair()
        val pubB64 = Base64.getEncoder().encodeToString(kp.publicKey)
        val rawManifest = """{"schema":1,"channel":"stable","keyId":"k1"}""".toByteArray(Charsets.UTF_8)
        val sigB64 = Base64.getEncoder().encodeToString(Ed25519Sign(kp.privateKey).sign(rawManifest)) + "\n"
        val keyMap = mapOf("k1" to pubB64)

        val ok = SignatureVerifier.verifyDetached(rawManifest, sigB64, "k1", keyMap)
        assertTrue(ok.valid)

        val tampered = rawManifest.copyOf().apply { this[size - 1] = ' '.code.toByte() }
        assertFalse(SignatureVerifier.verifyDetached(tampered, sigB64, "k1", keyMap).valid)
        assertFalse(SignatureVerifier.verifyDetached(rawManifest, sigB64, "unknown-key", keyMap).valid)
        assertFalse(SignatureVerifier.verifyDetached(rawManifest, "AAAA", "k1", keyMap).valid)
    }

    @Test
    fun nodeSignedDetachedVectorVerifiesWithTinkRawPublicKey() {
        // 由 scripts/sign-update.mjs 的 Ed25519 签名流程生成的测试向量（测试密钥，不是生产密钥）。
        val rawPublicKeyBase64 = "8e1i7k1V0xK+nqoMT+g5kDcMdMuX1TZXzofptvpSIVM="
        val manifestBytes = Base64.getDecoder().decode(
            "ewogICJzY2hlbWEiOiAxLAogICJjaGFubmVsIjogInN0YWJsZSIsCiAgImtleUlkIjogInRlc3QtdmVjdG9yLTIwMjYiLAogICJhcHAiOiB7CiAgICAidmVyc2lvbiI6ICIyLjIuMCIsCiAgICAidmVyc2lvbkNvZGUiOiA4LAogICAgImJ1aWxkIjogInRlc3R2ZWN0b3IiLAogICAgInVybCI6ICJodHRwczovL2V4YW1wbGUuY29tL2tleHUtc2hlbGwtMi4yLjAuYXBrIiwKICAgICJzaXplIjogMTIzLAogICAgInNoYTI1NiI6ICJhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhYWFhIiwKICAgICJwdWJsaXNoZWRBdCI6ICIyMDI2LTEyLTIxVDAwOjAwOjAwWiIsCiAgICAibm90ZXMiOiBbImNyb3NzLWxhbmd1YWdlIHRlc3QgdmVjdG9yIl0KICB9Cn0K",
        )
        val signatureBase64 = "NUDhfSGrdpWXrEFr+Y4s1XV65eG5zigkqB395uTFV6BpWwJCFyJFySMMAWdqjw/FIOMxrIkcogXvhu1luvQkBA=="
        val keyMap = mapOf("test-vector-2026" to rawPublicKeyBase64)

        val ok = SignatureVerifier.verifyDetached(manifestBytes, "$signatureBase64\n", "test-vector-2026", keyMap)
        assertTrue(ok.valid)
        // 即使 keyId 正确，改动任一字节或签名字节也必须拒绝。
        val tampered = manifestBytes.copyOf().apply { this[this.size - 2] = ' '.code.toByte() }
        assertFalse(SignatureVerifier.verifyDetached(tampered, signatureBase64, "test-vector-2026", keyMap).valid)
        val badSig = Base64.getDecoder().decode(signatureBase64).copyOf().apply { this[0] = (this[0].toInt() xor 1).toByte() }
        assertFalse(SignatureVerifier.verifyDetached(manifestBytes, Base64.getEncoder().encodeToString(badSig), "test-vector-2026", keyMap).valid)
    }

    @Test
    fun manifestParserValidatesSemverHttpsAndEligibility() {
        assertEquals(1_002_003L, ManifestParser.computeSemverVersionCode("1.2.3"))
        assertNull(ManifestParser.computeSemverVersionCode("1.2.3-beta.1"))
        assertNull(ManifestParser.computeSemverVersionCode("v1.2.3"))

        val validJson = """
            {
              "schema": 1,
              "channel": "stable",
              "keyId": "prod-1",
              "runtime": {
                "version": "1.0.1",
                "versionCode": 1000001,
                "build": "abc123",
                "minShellVersionCode": 8,
                "minShellVersionName": "2.2.0",
                "apiLevel": 1,
                "url": "https://github.com/OpenWTU/iChaoxingBoard/releases/download/runtime-v1.0.1/runtime-1.0.1.zip",
                "size": 1024,
                "sha256": "${"a".repeat(64)}",
                "publishedAt": "2026-12-20T00:00:00Z",
                "notes": ["修复问题"],
                "dbSchema": 1
              }
            }
        """.trimIndent()
        val parsed = ManifestParser.parseRuntimeManifest(validJson)
        assertEquals("1.0.1", parsed.runtime.version)

        assertEquals(
            RuntimeEligibility.ELIGIBLE,
            ManifestParser.evaluateRuntimeEligibility(parsed, 1_000_000L, 8L, 1, emptySet()),
        )
        assertEquals(
            RuntimeEligibility.UP_TO_DATE,
            ManifestParser.evaluateRuntimeEligibility(parsed, 1_000_001L, 8L, 1, emptySet()),
        )
        assertEquals(
            RuntimeEligibility.REQUIRES_SHELL_UPDATE,
            ManifestParser.evaluateRuntimeEligibility(parsed, 1_000_000L, 7L, 1, emptySet()),
        )
        assertEquals(
            RuntimeEligibility.INCOMPATIBLE_API_LEVEL,
            ManifestParser.evaluateRuntimeEligibility(parsed, 1_000_000L, 8L, 2, emptySet()),
        )
        assertEquals(
            RuntimeEligibility.BLACKLISTED,
            ManifestParser.evaluateRuntimeEligibility(parsed, 1_000_000L, 8L, 1, setOf("1.0.1")),
        )

        val httpJson = validJson.replace("https://", "http://")
        var rejectedHttp = false
        try {
            ManifestParser.parseRuntimeManifest(httpJson)
        } catch (_: IllegalArgumentException) {
            rejectedHttp = true
        }
        assertTrue(rejectedHttp)
    }

    @Test
    fun githubReleaseSelectorSkipsDraftAndPrereleaseAndPicksHighest() {
        val json = """
            [
              {
                "tag_name": "runtime-v1.2.0",
                "draft": true,
                "prerelease": false,
                "assets": [
                  {"name": "runtime-manifest.json", "browser_download_url": "https://example.com/m1"},
                  {"name": "runtime-manifest.json.sig", "browser_download_url": "https://example.com/s1"}
                ]
              },
              {
                "tag_name": "runtime-v1.1.0-rc.1",
                "draft": false,
                "prerelease": true,
                "assets": [
                  {"name": "runtime-manifest.json", "browser_download_url": "https://example.com/m2"},
                  {"name": "runtime-manifest.json.sig", "browser_download_url": "https://example.com/s2"}
                ]
              },
              {
                "tag_name": "runtime-v1.0.2",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {"name": "runtime-manifest.json", "browser_download_url": "https://example.com/m3"},
                  {"name": "runtime-manifest.json.sig", "browser_download_url": "https://example.com/s3"}
                ]
              },
              {
                "tag_name": "runtime-v1.0.5",
                "draft": false,
                "prerelease": false,
                "assets": [
                  {"name": "runtime-manifest.json", "browser_download_url": "https://example.com/m4"},
                  {"name": "runtime-manifest.json.sig", "browser_download_url": "https://example.com/s4"}
                ]
              }
            ]
        """.trimIndent()
        val picked = ManifestParser.selectLatestGitHubRelease(json, "runtime-v", "runtime-manifest.json")
        assertNotNull(picked)
        assertEquals("1.0.5", picked!!.version)
        assertEquals("https://example.com/m4", picked.manifestUrl)
    }

    @Test
    fun safeZipExtractorRejectsTraversalAndExtractsValidBundle() {
        assertFalse(SafeZipExtractor.isSafeEntryName("../evil.js"))
        assertFalse(SafeZipExtractor.isSafeEntryName("/etc/passwd"))
        assertFalse(SafeZipExtractor.isSafeEntryName("a\\b.txt"))
        assertTrue(SafeZipExtractor.isSafeEntryName("data/font_map_table.json"))

        val zipFile = createRuntimeZip(tempFolder.newFile("rt.zip"))
        val outDir = tempFolder.newFolder("extracted")
        SafeZipExtractor.extract(zipFile, outDir)
        assertTrue(SafeZipExtractor.validateRuntimeLayout(outDir))
    }

    @Test
    fun runtimeStorePromotesStagesBacksUpDbAndAutoRollsBack() {
        val filesDir = tempFolder.newFolder("files")
        val dataDir = File(filesDir, "node-data").apply { mkdirs() }
        val dbFile = File(dataDir, "study.db").apply { writeText("v1-db-content") }

        val store = RuntimeStore(filesDir)
        // 初始化 1.0.0 seed 目录
        val seedDir = store.versionDir("1.0.0").apply { mkdirs() }
        writeValidRuntimeFiles(seedDir)
        store.savePointer(RuntimePointer(activeVersion = "1.0.0", seedVersion = "1.0.0"))

        val zipFile = createRuntimeZip(tempFolder.newFile("rt-1.0.1.zip"))
        val manifest = RuntimeManifest(
            schema = 1,
            channel = "stable",
            keyId = "k1",
            runtime = RuntimeArtifact(
                version = "1.0.1",
                versionCode = 1_000_001L,
                build = "b1",
                minShellVersionCode = 8L,
                minShellVersionName = "2.2.0",
                apiLevel = 1,
                url = "https://example.com/rt.zip",
                size = zipFile.length(),
                sha256 = SignatureVerifier.sha256Hex(zipFile),
                publishedAt = "2026-12-20T00:00:00Z",
                notes = emptyList(),
                dbSchema = 1,
            ),
        )
        store.stageRuntimeZip(zipFile, manifest)
        assertEquals("1.0.1", store.loadPointer().stagedVersion)

        // 第一次冷启动：自动备份 DB 并切到 1.0.1 试运行
        val boot1 = store.prepareBootRuntime(dataDir)
        assertEquals("1.0.1", boot1.runtime.version)
        assertTrue(boot1.isTrial)

        // 模拟新版本损坏 DB 后崩溃（未调用 markTrialHealthy），下一次冷启动自动回滚并恢复 DB
        dbFile.writeText("corrupted-by-1.0.1")
        val boot2 = store.prepareBootRuntime(dataDir)
        assertEquals("1.0.0", boot2.runtime.version)
        assertEquals("1.0.1", boot2.autoRolledBackVersion)
        assertFalse(boot2.isTrial)
        assertEquals("v1-db-content", dbFile.readText())
        assertTrue(store.loadPointer().blacklistedVersions.contains("1.0.1"))
    }

    @Test
    fun runtimePointerNullFieldsAndLegacyNullStringsSelfHeal() {
        val filesDir = tempFolder.newFolder("null-pointer-files")
        val store = RuntimeStore(filesDir)
        store.savePointer(RuntimePointer(activeVersion = "1.0.0", seedVersion = "1.0.0"))
        val loaded = store.loadPointer()
        assertNull(loaded.previousVersion)
        assertNull(loaded.trialVersion)
        assertNull(loaded.trialBackupDir)
        assertNull(loaded.lastRollbackReason)
        assertTrue(loaded.blacklistedVersions.isEmpty())

        // 模拟 Android org.json 把 JSONObject.NULL 用 optString 读成字面量 "null" 后回写出来的旧 pointer.json。
        store.pointerFile.writeText(
            """
            {
              "activeVersion": "1.0.0",
              "previousVersion": "null",
              "seedVersion": "1.0.0",
              "seedShellVersionCode": 8,
              "stagedVersion": "null",
              "trialVersion": "null",
              "trialPreviousVersion": "null",
              "trialBackupDir": "null",
              "blacklistedVersions": ["null"],
              "lastRollbackReason": "运行时 null 上次启动未通过健康检查，已自动回滚"
            }
            """.trimIndent(),
        )
        val healed = RuntimeStore(filesDir).loadPointer()
        assertEquals("1.0.0", healed.activeVersion)
        assertNull(healed.previousVersion)
        assertNull(healed.stagedVersion)
        assertNull(healed.trialVersion)
        assertNull(healed.trialPreviousVersion)
        assertNull(healed.trialBackupDir)
        assertNull(healed.lastRollbackReason)
        assertTrue(healed.blacklistedVersions.isEmpty())
    }

    private fun writeValidRuntimeFiles(dir: File) {
        File(dir, "main.js").writeText("console.log('ok');")
        File(dir, "data").mkdirs()
        File(dir, "data/font_map_table.json").writeText("{}")
        File(dir, "web").mkdirs()
        File(dir, "web/index.html").writeText("<!doctype html>")
    }

    private fun createRuntimeZip(dest: File): File {
        ZipOutputStream(FileOutputStream(dest)).use { zos ->
            val files = mapOf(
                "main.js" to "console.log('ok');",
                "data/font_map_table.json" to "{}",
                "web/index.html" to "<!doctype html>",
            )
            for ((name, content) in files) {
                zos.putNextEntry(ZipEntry(name))
                zos.write(content.toByteArray(Charsets.UTF_8))
                zos.closeEntry()
            }
        }
        return dest
    }
}
