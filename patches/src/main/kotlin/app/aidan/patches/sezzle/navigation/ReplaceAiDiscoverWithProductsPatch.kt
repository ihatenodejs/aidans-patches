package app.aidan.patches.sezzle.navigation

import app.aidan.patches.sezzle.shared.Constants.COMPATIBILITY_SEZZLE
import app.aidan.patches.shared.HermesBundleEditor
import app.morphe.patcher.patch.PatchException
import app.morphe.patcher.patch.booleanOption
import app.morphe.patcher.patch.rawResourcePatch

private val EXPECTED_DISCOVER_TAB_GATE_BYTES = byteArrayOf(0x34, 0x01, 0x00, 0x3b)
private val HIDDEN_DISCOVER_TAB_GATE_BYTES = byteArrayOf(0x96.toByte(), 0x01, 0x76.toByte(), 0x01)

private val EXPECTED_SEZZLE_AI_BANNER_BYTES = byteArrayOf(0x34, 0x06, 0x00, 0x41)
private val HIDDEN_SEZZLE_AI_BANNER_BYTES = byteArrayOf(0x94.toByte(), 0x00, 0x76.toByte(), 0x00)

private val EXPECTED_SEZZLE_AI_PILL_BYTES = byteArrayOf(0x34, 0x05, 0x00, 0x89.toByte())
private val HIDDEN_SEZZLE_AI_PILL_BYTES = byteArrayOf(0x94.toByte(), 0x00, 0x76.toByte(), 0x00)

private const val PROTECTED_STACK_DEPENDENCY_OFFSET = 0xA79A1C
private val EXPECTED_PROTECTED_STACK_DEPENDENCY_BYTES = byteArrayOf(
    0xec.toByte(), 0x35, 0x00, 0x00
)
private val PRODUCTS_ROUTE_DEPENDENCY_BYTES = byteArrayOf(
    0xbc.toByte(), 0x16, 0x00, 0x00
)

private const val PROTECTED_STACK_ROUTE_COMPONENT_OFFSET = 0x2977
private val EXPECTED_ROUTE_COMPONENT_BYTES = byteArrayOf(
    0x45, 0x36, 0x36, 0xa3.toByte(), 0xaa.toByte(), 0x0c
)
private val PRODUCTS_ROUTE_COMPONENT_BYTES = byteArrayOf(
    0x45, 0x36, 0x36, 0xa3.toByte(), 0x66, 0x00
)

private const val PROTECTED_STACK_ROUTE_VISIBILITY_OFFSET = 0x298B
private val EXPECTED_ROUTE_VISIBILITY_BYTES = byteArrayOf(0x13, 0x03, 0x25)
private val VISIBLE_ROUTE_VISIBILITY_BYTES = byteArrayOf(0x96.toByte(), 0x03, 0x7e)
private val HIDDEN_ROUTE_VISIBILITY_BYTES = byteArrayOf(0x95.toByte(), 0x03, 0x7e)

private const val PROTECTED_STACK_ROUTE_LABEL_OFFSET = 0x299C
private val EXPECTED_ROUTE_LABEL_BYTES = byteArrayOf(0x90.toByte(), 0x37, 0x63, 0x39)
private val PRODUCTS_ROUTE_LABEL_BYTES = byteArrayOf(0x90.toByte(), 0x37, 0xf5.toByte(), 0x75)

private const val PROTECTED_STACK_ROUTE_ICON_CLOSURE_OFFSET = 0x29A9
private val EXPECTED_ROUTE_ICON_CLOSURE_BYTES = byteArrayOf(
    0x84.toByte(), 0x37, 0x0e, 0x4e, 0xf1.toByte()
)
private val PRODUCTS_ROUTE_ICON_CLOSURE_BYTES = byteArrayOf(
    0x84.toByte(), 0x37, 0x17, 0x4e, 0xf1.toByte()
)

// The Products route renders UnifiedSearch, which requires route.params to
// select its Products tab. The original DiscoverTab listener block is replaced
// with a Screen.initialParams assignment; the removed tabPress/focus listeners
// only tracked analytics and reset Discover's nested stack.
private const val PROTECTED_STACK_ROUTE_PARAMS_OFFSET = 0x29C3
private val EXPECTED_ROUTE_PARAMS_BYTES = byteArrayOf(
    0x02, 0x36, 0x8b.toByte(), 0x2d, 0x00, 0x00, 0xfe.toByte(), 0x22, 0x04, 0x00,
    0x84.toByte(), 0x37, 0x17, 0x4f, 0xf1.toByte(), 0x52, 0x36, 0x37, 0x00,
    0x84.toByte(), 0x37, 0x17, 0x50, 0xf1.toByte(), 0x52, 0x36, 0x37, 0x01,
    0x52, 0x30, 0x36, 0x03
)
private val PRODUCTS_ROUTE_PARAMS_BYTES = byteArrayOf(
    0x02, 0x37, 0xcd.toByte(), 0x5e, 0x00, 0x00, 0xd5.toByte(), 0xf9.toByte(), 0x11, 0x00,
    0x4a, 0x30, 0x37, 0x00, 0xa9.toByte(), 0x64,
    0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e,
    0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e
)

private val EXPECTED_DISCOVER_TAB_ICON_BYTES = byteArrayOf(
    0x34, 0x02, 0x00, 0x3b, 0x03, 0x02, 0x00, 0x3b, 0x02, 0x02, 0x01, 0x8c.toByte(),
    0x00, 0x00, 0x01, 0x00, 0x00, 0x5d, 0x02, 0x02, 0x00, 0x93.toByte(), 0x01, 0x6e,
    0x02, 0x03, 0x01, 0x02, 0x45, 0x02, 0x02, 0x00, 0x6b, 0x1b, 0x76, 0x02
)
private val SHOPPING_CART_TAB_ICON_BYTES = byteArrayOf(
    0x34, 0x01, 0x00, 0x3b, 0x01, 0x01, 0x84.toByte(), 0x45, 0x01, 0x01, 0x00,
    0xf3.toByte(), 0x79, 0x94.toByte(), 0x00, 0xd1.toByte(), 0x0e, 0x01, 0x00,
    0x02, 0x01, 0x61, 0x0a, 0x00, 0x00, 0x8a.toByte(), 0xfb.toByte(), 0x04, 0x00,
    0x76, 0x01
)

/**
 * Applies [replacement] when [expected] is present, accepts an already-patched
 * bundle, and fails on any other bytecode.
 */
private fun HermesBundleEditor.patchExpectedOrReplacement(
    offset: Int,
    expected: ByteArray,
    replacement: ByteArray,
    description: String
) {
    when {
        matchesBytes(offset, expected) -> patchBytes(offset, replacement)
        matchesBytes(offset, replacement) -> return
        else -> throw PatchException("Unexpected bytecode at $description")
    }
}

/**
 * Checks whether an encoded `GetById`/`GetByIdLong` instruction at [offset] references
 * [stringId]. [instructionLength] is the encoded length of the instruction.
 */
private fun referencesString(
    bytes: ByteArray,
    offset: Int,
    instructionLength: Int,
    stringId: Int
): Boolean {
    val actual = when (instructionLength) {
        6 -> (bytes[offset + 4].toInt() and 0xFF) or
            ((bytes[offset + 5].toInt() and 0xFF) shl 8)

        8 -> (bytes[offset + 4].toInt() and 0xFF) or
            ((bytes[offset + 5].toInt() and 0xFF) shl 8) or
            ((bytes[offset + 6].toInt() and 0xFF) shl 16) or
            ((bytes[offset + 7].toInt() and 0xFF) shl 24)

        else -> return false
    }
    return actual == stringId
}

@Suppress("unused")
val replaceAiDiscoverWithProductsPatch = rawResourcePatch(
    name = "Replace AI Discover with Products",
    description = "Replaces the AI Discover navigation tab with Sezzle's original non-AI Products tab and removes the Sezzle AI callout in search. Includes an option to remove the Products tab completely.",
    default = true
) {
    category("Interface")
    compatibleWith(COMPATIBILITY_SEZZLE)

    val removeProductsTab = booleanOption(
        key = "removeProductsTab",
        default = false,
        title = "Remove Products Tab",
        description = "Removes the Products tab from the navigation bar altogether instead of keeping it as a replacement for Discover."
    )

    execute {
        val bundleFile = get("assets/index.android.bundle")
        if (!bundleFile.exists()) {
            throw PatchException("assets/index.android.bundle not found")
        }

        val editor = HermesBundleEditor(bundleFile.readBytes())

        val protectedStackOffset = editor.findFunctionOffsetByName("ProtectedStack")
            ?: throw PatchException("ProtectedStack function not found")
        val discoverTabBarStateOffset = editor.findFunctionOffsetByName("useDiscoverTabBarState")
            ?: throw PatchException("useDiscoverTabBarState function not found")

        // 1. Keep the replacement Products route selectable. The app's tab bar
        // effect redirects away from a disabled DiscoverTab, so the route must
        // report itself enabled here even though the original AI gate function
        // is disabled below.
        val useDiscoverTabId = editor.findStringId("useDiscoverTab")
            ?: throw PatchException("String 'useDiscoverTab' not found")
        val isEnabledId = editor.findStringId("isEnabled")
            ?: throw PatchException("String 'isEnabled' not found")

        val bytes = editor.toByteArray()
        val scanLimit = minOf(discoverTabBarStateOffset + 20_000, bytes.size - 16)
        var isEnabledPatched = false
        for (offset in discoverTabBarStateOffset until scanLimit) {
            val useDiscoverOpcode = bytes[offset]
            val useDiscoverLength = when (useDiscoverOpcode) {
                0x45.toByte() -> 6
                0x46.toByte() -> 8
                else -> continue
            }
            if (!referencesString(bytes, offset, useDiscoverLength, useDiscoverTabId)) continue

            val callOffset = offset + useDiscoverLength
            if (bytes[callOffset] != 0x6C.toByte()) continue

            val isEnabledOffset = callOffset + 4
            val isEnabledOpcode = bytes[isEnabledOffset]
            val isEnabledLength = when (isEnabledOpcode) {
                0x45.toByte() -> 6
                0x46.toByte() -> 8
                else -> continue
            }
            if (!referencesString(bytes, isEnabledOffset, isEnabledLength, isEnabledId)) continue

            val destination = bytes[isEnabledOffset + 1]
            val isEnabledValue = if (removeProductsTab.value == true) 0x96.toByte() else 0x95.toByte()
            editor.patchBytes(
                isEnabledOffset,
                byteArrayOf(
                    isEnabledValue, destination,
                    isEnabledValue, destination,
                    isEnabledValue, destination
                ).copyOf(isEnabledLength)
            )
            isEnabledPatched = true
            break
        }
        if (!isEnabledPatched) {
            throw PatchException("Could not find useDiscoverTab().isEnabled in useDiscoverTabBarState")
        }

        // 2. Disable useDiscoverTabEnabled gate function: returns false
        val discoverTabEnabledOffset = editor.findFunctionOffsetByName("useDiscoverTabEnabled")
            ?: throw PatchException("useDiscoverTabEnabled function not found")
        editor.patchBytesIfMatches(
            discoverTabEnabledOffset,
            EXPECTED_DISCOVER_TAB_GATE_BYTES,
            HIDDEN_DISCOVER_TAB_GATE_BYTES
        )

        // 3. Remove Sezzle AI banner in search: SezzleAIBanner component returns null
        val sezzleAiBannerOffset = editor.findFunctionOffsetByName("SezzleAIBanner")
            ?: throw PatchException("SezzleAIBanner function not found")
        editor.patchBytesIfMatches(
            sezzleAiBannerOffset,
            EXPECTED_SEZZLE_AI_BANNER_BYTES,
            HIDDEN_SEZZLE_AI_BANNER_BYTES
        )

        // 4. Remove Sezzle AI pill in search: SezzleAIPill component returns null
        val sezzleAiPillOffset = editor.findFunctionOffsetByName("SezzleAIPill")
            ?: throw PatchException("SezzleAIPill function not found")
        editor.patchBytesIfMatches(
            sezzleAiPillOffset,
            EXPECTED_SEZZLE_AI_PILL_BYTES,
            HIDDEN_SEZZLE_AI_PILL_BYTES
        )

        // 5. Rewire the DiscoverTab route to UnifiedSearch's Products search view,
        // or force the route hidden when the Products tab is removed entirely.
        val visibilityOffset = protectedStackOffset + PROTECTED_STACK_ROUTE_VISIBILITY_OFFSET
        if (removeProductsTab.value == true) {
            when {
                editor.matchesBytes(visibilityOffset, EXPECTED_ROUTE_VISIBILITY_BYTES) ||
                    editor.matchesBytes(visibilityOffset, VISIBLE_ROUTE_VISIBILITY_BYTES) ->
                    editor.patchBytes(visibilityOffset, HIDDEN_ROUTE_VISIBILITY_BYTES)

                editor.matchesBytes(visibilityOffset, HIDDEN_ROUTE_VISIBILITY_BYTES) -> Unit

                else -> throw PatchException("Unexpected bytecode at ProtectedStack route visibility")
            }
        } else {
            editor.patchExpectedOrReplacement(
                PROTECTED_STACK_DEPENDENCY_OFFSET,
                EXPECTED_PROTECTED_STACK_DEPENDENCY_BYTES,
                PRODUCTS_ROUTE_DEPENDENCY_BYTES,
                "ProtectedStack Discover dependency module"
            )
            editor.patchExpectedOrReplacement(
                protectedStackOffset + PROTECTED_STACK_ROUTE_COMPONENT_OFFSET,
                EXPECTED_ROUTE_COMPONENT_BYTES,
                PRODUCTS_ROUTE_COMPONENT_BYTES,
                "ProtectedStack Discover route component"
            )
            when {
                editor.matchesBytes(visibilityOffset, EXPECTED_ROUTE_VISIBILITY_BYTES) ||
                    editor.matchesBytes(visibilityOffset, HIDDEN_ROUTE_VISIBILITY_BYTES) ->
                    editor.patchBytes(visibilityOffset, VISIBLE_ROUTE_VISIBILITY_BYTES)

                editor.matchesBytes(visibilityOffset, VISIBLE_ROUTE_VISIBILITY_BYTES) -> Unit

                else -> throw PatchException("Unexpected bytecode at ProtectedStack route visibility")
            }
            editor.patchExpectedOrReplacement(
                protectedStackOffset + PROTECTED_STACK_ROUTE_LABEL_OFFSET,
                EXPECTED_ROUTE_LABEL_BYTES,
                PRODUCTS_ROUTE_LABEL_BYTES,
                "ProtectedStack Discover route label"
            )

            val iconClosureOffset = protectedStackOffset + PROTECTED_STACK_ROUTE_ICON_CLOSURE_OFFSET
            val iconClosureAlreadyRewired =
                editor.matchesBytes(iconClosureOffset, PRODUCTS_ROUTE_ICON_CLOSURE_BYTES)
            editor.patchExpectedOrReplacement(
                iconClosureOffset,
                EXPECTED_ROUTE_ICON_CLOSURE_BYTES,
                PRODUCTS_ROUTE_ICON_CLOSURE_BYTES,
                "ProtectedStack Discover route icon environment"
            )
            editor.patchExpectedOrReplacement(
                protectedStackOffset + PROTECTED_STACK_ROUTE_PARAMS_OFFSET,
                EXPECTED_ROUTE_PARAMS_BYTES,
                PRODUCTS_ROUTE_PARAMS_BYTES,
                "ProtectedStack Discover route params"
            )

            val discoverIconOffsets = editor.findFunctionOffsetsByName("tabBarIcon").filter {
                editor.matchesBytes(it, EXPECTED_DISCOVER_TAB_ICON_BYTES)
            }
            when {
                discoverIconOffsets.size == 1 -> {
                    val discoverIconOffset = discoverIconOffsets.single()
                    editor.patchBytes(discoverIconOffset, SHOPPING_CART_TAB_ICON_BYTES)
                    val functionIndex = editor.findFunctionIndexByOffset(discoverIconOffset)
                        ?: throw PatchException("Discover tab icon function header not found")
                    editor.redirectFunctionHeader(functionIndex, discoverIconOffset, SHOPPING_CART_TAB_ICON_BYTES.size)
                }

                iconClosureAlreadyRewired -> Unit

                else -> throw PatchException(
                    "Expected one Discover tab icon closure, found ${discoverIconOffsets.size}"
                )
            }
        }

        editor.updateFooterHash()
        bundleFile.writeBytes(editor.toByteArray())
    }
}
