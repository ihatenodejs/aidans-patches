package app.aidan.patches.sezzle.navigation

import app.aidan.patches.sezzle.shared.Constants.COMPATIBILITY_SEZZLE
import app.aidan.patches.shared.HermesBundleEditor
import app.morphe.patcher.patch.PatchException
import app.morphe.patcher.patch.rawResourcePatch

private val EXPECTED_SHOP_TAB_ICON_BYTES = byteArrayOf(
    0x34, 0x01, 0x00, 0x3b, 0x01, 0x01, 0x84.toByte(), 0x45, 0x01, 0x01, 0x00,
    0xf3.toByte(), 0x79, 0x94.toByte(), 0x00, 0xd1.toByte(), 0x0e, 0x01, 0x00,
    0x02, 0x01, 0x61, 0x0a, 0x00, 0x00, 0x8a.toByte(), 0xfb.toByte(), 0x04, 0x00,
    0x76, 0x01
)
private val HOME_SHOP_TAB_ICON_BYTES = EXPECTED_SHOP_TAB_ICON_BYTES.copyOf().also {
    it[11] = 0x03
    it[12] = 0x07
}

// useTabBarIcons() loads these Material icon names into its image-source map.
private val EXPECTED_TAB_ICON_LIST_BYTES = byteArrayOf(
    0x56, 0xf3.toByte(), 0x79, 0x1f, 0x04, 0x40, 0xbe.toByte(), 0x45, 0x68,
    0x8e.toByte(), 0x15, 0x4d, 0x68
)
private val HOME_TAB_ICON_LIST_BYTES = EXPECTED_TAB_ICON_LIST_BYTES.copyOf().also {
    it[3] = 0x03
    it[4] = 0x07
}

private fun HermesBundleEditor.findPatternOffsets(pattern: ByteArray): List<Int> {
    val bytes = toByteArray()
    val offsets = mutableListOf<Int>()
    for (offset in 0..(bytes.size - pattern.size)) {
        var matches = true
        for (index in pattern.indices) {
            if (bytes[offset + index] != pattern[index]) {
                matches = false
                break
            }
        }
        if (matches) {
            offsets.add(offset)
        }
    }
    return offsets
}

/**
 * Renames the Shop tab to Home and swaps its Material shopping-cart glyph for
 * the home glyph.
 *
 * The tab keeps Sezzle's stock store screen. Replacing StoreRoot's composition
 * is not safe on 5.3.24: its synthetic child wiring expects component props that
 * the module dependency table cannot supply, so the replacement dashboard either
 * renders blank or mounts PaymentStreakBanner without `sezzleUpCreditLimit` and
 * trips the app error boundary.
 */
@Suppress("unused")
val renameShopToHomePatch = rawResourcePatch(
    name = "Rename Shop to Home",
    description = "Renames the Shop bottom navigation tab to Home.",
    default = true
) {
    category("Interface")
    compatibleWith(COMPATIBILITY_SEZZLE)

    execute {
        val bundleFile = get("assets/index.android.bundle")
        if (!bundleFile.exists()) {
            throw PatchException("assets/index.android.bundle not found")
        }

        val editor = HermesBundleEditor(bundleFile.readBytes())

        val protectedStackOffset = editor.findFunctionOffsetByName("ProtectedStack")
            ?: throw PatchException("ProtectedStack function not found")

        val oldTitleId = editor.findStringId("navigation.Shop")
            ?: throw PatchException("String 'navigation.Shop' not found")
        val newTitleId = editor.findStringId("navigation.Home")
            ?: throw PatchException("String 'navigation.Home' not found")

        val bytes = editor.toByteArray()
        val oldTitleLow = (oldTitleId and 0xFF).toByte()
        val oldTitleHigh = ((oldTitleId ushr 8) and 0xFF).toByte()
        val newTitleLow = (newTitleId and 0xFF).toByte()
        val newTitleHigh = ((newTitleId ushr 8) and 0xFF).toByte()

        var titlePatched = false
        for (i in protectedStackOffset until minOf(protectedStackOffset + 15_000, bytes.size - 3)) {
            // LoadConstString opcode is 0x90, format: [0x90, reg, id_low, id_high].
            if ((bytes[i].toInt() and 0xFF) == 0x90 &&
                bytes[i + 2] == oldTitleLow &&
                bytes[i + 3] == oldTitleHigh
            ) {
                bytes[i + 2] = newTitleLow
                bytes[i + 3] = newTitleHigh
                titlePatched = true
                break
            }
        }
        if (!titlePatched) {
            throw PatchException("Could not find LoadConstString instruction for navigation.Shop in ProtectedStack")
        }

        val tabIconOffsets = editor.findFunctionOffsetsByName("tabBarIcon")
        val shopIconOffsets = tabIconOffsets.filter {
            editor.matchesBytes(it, EXPECTED_SHOP_TAB_ICON_BYTES) ||
                editor.matchesBytes(it, HOME_SHOP_TAB_ICON_BYTES)
        }
        if (shopIconOffsets.size != 1) {
            throw PatchException("Expected one Shop tab icon closure, found ${shopIconOffsets.size}")
        }
        val shopIconOffset = shopIconOffsets.single()
        if (editor.matchesBytes(shopIconOffset, EXPECTED_SHOP_TAB_ICON_BYTES)) {
            editor.patchBytes(shopIconOffset, HOME_SHOP_TAB_ICON_BYTES)
        }

        val pendingIconListOffsets = editor.findPatternOffsets(EXPECTED_TAB_ICON_LIST_BYTES)
        val homeIconListOffsets = editor.findPatternOffsets(HOME_TAB_ICON_LIST_BYTES)
        when {
            pendingIconListOffsets.size == 1 && homeIconListOffsets.isEmpty() -> {
                val iconListOffset = pendingIconListOffsets.single()
                editor.patchBytes(iconListOffset + 3, byteArrayOf(0x03, 0x07))
            }

            pendingIconListOffsets.isEmpty() && homeIconListOffsets.size == 1 -> Unit

            else -> throw PatchException(
                "Expected one tab bar icon list, found ${pendingIconListOffsets.size + homeIconListOffsets.size}"
            )
        }

        editor.updateFooterHash()
        bundleFile.writeBytes(editor.toByteArray())
    }
}
