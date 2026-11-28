package util

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class PatchListGeneratorTest {
    @Rule
    @JvmField
    val temporaryFolder = TemporaryFolder()

    private fun bundle(manifest: String?): File {
        val file = temporaryFolder.newFile("bundle.mpp")
        ZipOutputStream(file.outputStream()).use { zip ->
            if (manifest != null) {
                zip.putNextEntry(ZipEntry("META-INF/MANIFEST.MF"))
                zip.write(manifest.toByteArray(Charsets.UTF_8))
                zip.closeEntry()
            }
        }
        return file
    }

    @Test
    fun readsVersionFromBundleManifest() {
        assertEquals("1.2.3", bundleVersion(bundle("Manifest-Version: 1.0\r\nVersion: 1.2.3\r\n\r\n")))
    }

    @Test
    fun rejectsMissingManifest() {
        assertThrows(IllegalStateException::class.java) { bundleVersion(bundle(null)) }
    }

    @Test
    fun rejectsMissingVersion() {
        assertThrows(IllegalStateException::class.java) {
            bundleVersion(bundle("Manifest-Version: 1.0\r\n\r\n"))
        }
    }

    @Test
    fun rejectsDuplicateVersion() {
        assertThrows(IllegalStateException::class.java) {
            bundleVersion(bundle("Manifest-Version: 1.0\r\nVersion: 1\r\nVersion: 2\r\n\r\n"))
        }
    }

    @Test
    fun rejectsBlankVersion() {
        assertThrows(IllegalStateException::class.java) {
            bundleVersion(bundle("Manifest-Version: 1.0\r\nVersion: \r\n\r\n"))
        }
    }

    @Test
    fun rejectsBundleClassShadowedByParent() {
        val file = temporaryFolder.newFile("shadowed.mpp")
        ZipOutputStream(file.outputStream()).use { zip ->
            zip.putNextEntry(ZipEntry("util/PatchListGeneratorTest.class"))
            zip.write(byteArrayOf(0))
            zip.closeEntry()
        }

        assertThrows(IllegalStateException::class.java) {
            requireIsolatedBundle(file, javaClass.classLoader)
        }
    }

    @Test
    fun acceptsIdenticalGeneratorClass() {
        val resource = "util/PatchListGeneratorTest.class"
        val file = temporaryFolder.newFile("identical.mpp")
        ZipOutputStream(file.outputStream()).use { zip ->
            zip.putNextEntry(ZipEntry(resource))
            javaClass.classLoader.getResourceAsStream(resource)!!.use { it.copyTo(zip) }
            zip.closeEntry()
        }

        requireIsolatedBundle(file, javaClass.classLoader)
    }

    @Test
    fun rejectsPatcherClassEvenWhenIdentical() {
        val resource = "app/morphe/patcher/patch/Patch.class"
        val file = temporaryFolder.newFile("patcher.mpp")
        ZipOutputStream(file.outputStream()).use { zip ->
            zip.putNextEntry(ZipEntry(resource))
            javaClass.classLoader.getResourceAsStream(resource)!!.use { it.copyTo(zip) }
            zip.closeEntry()
        }

        assertThrows(IllegalStateException::class.java) {
            requireIsolatedBundle(file, javaClass.classLoader)
        }
    }

    @Test
    fun acceptsUnshadowedBundleClass() {
        val file = temporaryFolder.newFile("isolated.mpp")
        ZipOutputStream(file.outputStream()).use { zip ->
            zip.putNextEntry(ZipEntry("example/BundleOnly.class"))
            zip.write(byteArrayOf(0))
            zip.closeEntry()
        }

        requireIsolatedBundle(file, javaClass.classLoader)
    }
}
