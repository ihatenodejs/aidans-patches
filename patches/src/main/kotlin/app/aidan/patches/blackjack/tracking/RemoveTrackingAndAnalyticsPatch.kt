package app.aidan.patches.blackjack.tracking

import app.aidan.patches.blackjack.shared.COMPATIBILITY_BLACKJACK
import app.morphe.patcher.patch.PatchException
import app.morphe.patcher.patch.rawResourcePatch

private val ARM64_RETURN = byteArrayOf(0xc0.toByte(), 0x03, 0x5f, 0xd6.toByte())

@Suppress("unused")
val removeTrackingAndAnalyticsPatch = rawResourcePatch(
    name = "Remove Tracking and Analytics",
    description = "Neutralizes active advertising telemetry, analytics, attribution, and crash reporting.",
    default = true
) {
    category("Privacy")
    compatibleWith(COMPATIBILITY_BLACKJACK)

    execute {
        val library = get("lib/arm64-v8a/libil2cpp.so")
        if (!library.exists()) throw PatchException("Missing arm64 IL2CPP library")
        val bytes = library.readBytes()

        /**
         * Writes an ARM64 return at byte [offset] in the in-memory library after checking
         * [expected], or does nothing if already patched. [target] identifies errors;
         * this helper does not write the file.
         *
         * @throws PatchException if the return extends past the library or expected bytes differ.
         * @throws IndexOutOfBoundsException if an unchecked negative offset or expected range is invalid.
         */
        fun disable(offset: Int, expected: ByteArray, target: String) {
            if (bytes.size < offset + ARM64_RETURN.size) throw PatchException("$target is outside libil2cpp.so")
            if (ARM64_RETURN.indices.all { bytes[offset + it] == ARM64_RETURN[it] }) return
            if (!expected.indices.all { bytes[offset + it] == expected[it] }) {
                throw PatchException("$target byte sequence mismatch at 0x${offset.toString(16)}")
            }
            System.arraycopy(ARM64_RETURN, 0, bytes, offset, ARM64_RETURN.size)
        }

        disable(0x4576158, byteArrayOf(0xfe.toByte(), 0x4f, 0xbf.toByte(), 0xa9.toByte()), "Tripledot Analytics.SendEvent")
        disable(0x4576200, byteArrayOf(0xff.toByte(), 0x83.toByte(), 0x04, 0xd1.toByte()), "Tripledot Analytics.SendEventInternal")
        disable(0x4576e60, byteArrayOf(0xff.toByte(), 0x83.toByte(), 0x03, 0xd1.toByte()), "Tripledot Analytics.SendToSinks")
        listOf(
            0x2493734 to byteArrayOf(0xfe.toByte(), 0x5f, 0xbd.toByte(), 0xa9.toByte()),
            0x2493874 to byteArrayOf(0xe8.toByte(), 0x0f, 0x1d, 0xfc.toByte()),
            0x24939c4 to byteArrayOf(0xfe.toByte(), 0x5f, 0xbd.toByte(), 0xa9.toByte()),
            0x2493b04 to byteArrayOf(0xfe.toByte(), 0x5f, 0xbd.toByte(), 0xa9.toByte()),
            0x2493c44 to byteArrayOf(0xfe.toByte(), 0x57, 0xbe.toByte(), 0xa9.toByte()),
            0x2493d54 to byteArrayOf(0xfe.toByte(), 0x0f, 0x1d, 0xf8.toByte()),
            0x2493db8 to byteArrayOf(0xff.toByte(), 0x43, 0x01, 0xd1.toByte())
        ).forEach { (offset, expected) -> disable(offset, expected, "FirebaseAnalytics.LogEvent") }
        listOf(0x24be828, 0x24be970, 0x24be9d8).forEach { offset ->
            disable(offset, byteArrayOf(0xfe.toByte(), 0x57, 0xbe.toByte(), 0xa9.toByte()), "Crashlytics report")
        }
        disable(0x23b0c6c, byteArrayOf(0xfe.toByte(), 0x0f, 0x1e, 0xf8.toByte()), "Adjust.InitSdk")
        listOf(
            0x23b2b9c to byteArrayOf(0xfe.toByte(), 0x0f, 0x1e, 0xf8.toByte()),
            0x23b51bc to byteArrayOf(0xfe.toByte(), 0x57, 0xbe.toByte(), 0xa9.toByte()),
            0x23b5e88 to byteArrayOf(0xfe.toByte(), 0x0f, 0x1e, 0xf8.toByte()),
            0x23b5ef0 to byteArrayOf(0xfe.toByte(), 0x57, 0xbe.toByte(), 0xa9.toByte()),
            0x23b675c to byteArrayOf(0xfe.toByte(), 0x57, 0xbe.toByte(), 0xa9.toByte())
        ).forEach { (offset, expected) -> disable(offset, expected, "Adjust tracking") }
        disable(0x4584d38, byteArrayOf(0xfe.toByte(), 0x57, 0xbe.toByte(), 0xa9.toByte()), "AppsFlyerAnalyticsSink.Initialize")
        disable(0x4a09928, byteArrayOf(0xff.toByte(), 0x83.toByte(), 0x02, 0xd1.toByte()), "Unity Analytics.AnalyticsService.Initialize")
        library.writeBytes(bytes)
    }
}
