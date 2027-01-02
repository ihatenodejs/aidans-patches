# Blackjack Patch Specifications

## Overview

This document details the binary bytecode and native asset patches available for **Blackjack** (`com.tripledot.blackjack`).

| Patch Name                                                            | Type                    | Default | Description                                                                                                                                                                |
| --------------------------------------------------------------------- | ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Add Custom Chip Store](#patch-add-custom-chip-store)                 | `compositeFeaturePatch` | `true`  | Replaces the defunct in-game chip store with a native Android dialog allowing players to enter any chip amount, backed by an internal ARM64 native hook in `libil2cpp.so`. |
| [Skip to Next Level](#patch-skip-to-next-level)                       | `bytecodePatch`         | `true`  | Allows players to skip to the next level by tapping the level progress indicator in the main menu.                                                                         |
| [Remove Ads](#patch-remove-ads)                                       | `rawResourcePatch`      | `true`  | Removes banner, interstitial, and rewarded advertising and removes ad-based chip offers.                                                                                   |
| [Remove Tracking and Analytics](#patch-remove-tracking-and-analytics) | `rawResourcePatch`      | `true`  | Neutralizes active advertising telemetry, analytics, attribution, and crash reporting.                                                                                     |
| [Remove Internet Permissions](#patch-remove-internet-permissions)     | `resourcePatch`         | `true`  | Removes Internet permissions from AndroidManifest.xml to prevent network access.                                                                                           |
| [Remove Notifications](#patch-remove-notifications)                   | `resourcePatch`         | `true`  | Removes notification permissions from AndroidManifest.xml to eliminate push notifications entirely.                                                                        |

---

## Patch: Add Custom Chip Store

- **Name:** Add Custom Chip Store
- **Target Package:** `com.tripledot.blackjack`
- **Supported Versions:** `2.24.01`
- **Default State:** `true` (Enabled by default)
- **Type:** Composite Feature Patch (`compositeFeaturePatch`) with Extension DEX (`extendWith`)
- **Dependencies:** None
- **Extension Classes:** `app.aidan.extension.blackjack.ChipBalanceDialog`

### 1. Motivation & Purpose

In offline or patched environments, Blackjack's native in-game chip store is non-functional, and the game contains no debugging console. The **Add Custom Chip Store** composite patch modifies the native ARM64 engine inside `lib/arm64-v8a/libil2cpp.so` and injects an Android Dalvik dialog hook to allow players to set arbitrary chip balances.

### 2. Technical Implementation & Injection Points

#### Native ARM64 Hook Layer (`lib/arm64-v8a/libil2cpp.so`)

1. **`BlackjackApplication.OpenShop` (Offset `0x23fbfe0`):**
   - Replaces store opening with a call to `NativePopupFactory.Create` (`0x45d500c`), ensuring the native popup callback is initialized, followed by a call to `Tripledot.NativePopup.AndroidNativePopup.ShowPopup` (`0x45d4bdc`).
2. **`BlackjackApplication.CheckUpdateToVersion` (Offset `0x23fd15c`):**
   - Replaces prologue with the unified 196-byte app hook (`UNIFIED_APP_HOOK`).
   - If input is numeric, parses the chip balance via `System.Int64.TryParse` (`0x3ee8cf8`), calculates the delta against `PlayerProfile.SetDebugCredit` (`0x23f7d48`), and executes `BlackjackApplication.AddChips` (`0x23fc64c`).
   - If input is `"skip_level"`, advances to the next level via `PlayerProfile.get_LevelData` (`0x23f6d54`), `PlayerProfile.EarnXp` (`0x23f7428`), and `BlackjackApplication.GoToLastPlayedTable` (`0x23fc7f4`).

#### Dalvik Bytecode Hook Layer

- **Class:** `Lcom/tripledot/NativePopup;`
- **Method:** `ShowPopup(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)V`
- **Injected Bytecode (at instruction offset 0):**

  ```smali
  invoke-static {}, Lapp/aidan/extension/blackjack/ChipBalanceDialog;->show()V
  return-void
  ```

#### Extension Behavior (`ChipBalanceDialog.java`)

1. Resolves `com.unity3d.player.UnityPlayer.currentActivity` reflectively.
2. Reads current chips from `SimpleStorage/PlayerData.json` (`value.Credit`).
3. Inflates an `AlertDialog` with a numeric `EditText` padded with 24dp horizontal margins.
4. On positive action ("Set Chips"):
   - Parses the input text, removing commas and spaces.
   - Clamps negative values to `0`.
   - Sends the decimal string to Unity via `UnitySendMessage("BlackjackApplication", "CheckUpdateToVersion", amount)`.

## Patch: Skip to Next Level

- **Name:** Skip to Next Level
- **Target Package:** `com.tripledot.blackjack`
- **Supported Versions:** `2.24.01`
- **Default State:** `true` (Enabled by default)
- **Type:** Dalvik Bytecode Patch (`bytecodePatch`) with Extension DEX (`extendWith`)
- **Dependencies:** None
- **Extension Classes:** `app.aidan.extension.blackjack.SkipLevelDialog`

### 1. Motivation & Purpose

Advancing levels in Blackjack normally requires grinding hundreds of hands to accumulate experience points. The **Skip to Next Level** patch allows players to tap the level indicator in the main menu HUD to immediately advance to the next level.

### 2. Technical Implementation & Bytecode Hook

- **Class:** `Lcom/unity3d/player/UnityPlayerActivity;`
- **Method:** `onCreate(Landroid/os/Bundle;)V`
- **Injected Bytecode (immediately before terminal `return-void`):**

  ```smali
  invoke-static {p0}, Lapp/aidan/extension/blackjack/SkipLevelDialog;->install(Landroid/app/Activity;)V
  ```

#### Touch Proxy & Dialog Flow (`SkipLevelDialog.java`)

1. Replaces the activity's `Window.Callback` with a dynamic `java.lang.reflect.Proxy`.
2. Inspects `dispatchTouchEvent` events for `MotionEvent.ACTION_UP`.
3. Validates touch coordinates against the safe-area-relative next-level badge rectangle using `MotionEvent.getX()` and `getY()` against the decor-view bounds and root window insets:
   - `0.75 <= (event.getX() / decorView.getWidth()) <= 0.85`
   - `-0.02 <= ((event.getY() - topSystemInset) / contentHeight) <= 0.05`
   - The badge is anchored at the top of Unity's safe area, which accounts for display cutouts and differing status-bar heights without making the entire top HUD interactive.
4. Debounces taps within 1,500 ms to prevent duplicate dialogs.
5. Reads `value.Level` from `PlayerData.json`.
6. Displays an `AlertDialog` prompting: `"Do you want to skip to Level {currentLevel + 1}?"`.
7. On confirmation, sends `UnitySendMessage("BlackjackApplication", "CheckUpdateToVersion", "skip_level")`. The binary hook sets XP to maximum and executes `EarnXp(1)`, triggering the official level-up sequence and animations.

---

## Patch: Remove Ads

- **Name:** Remove Ads
- **Target Package:** `com.tripledot.blackjack`
- **Supported Versions:** `2.24.01`
- **Default State:** `true` (Enabled by default)
- **Type:** Raw Binary / Asset Patch (`rawResourcePatch`)
- **Dependencies:** None

### 1. Motivation & Purpose

Blackjack displays intrusive interstitial ads between hands, banners along screen borders, and rewarded video containers encouraging players to watch ads for chip bonuses. This patch neutralizes all ad triggers directly at the native IL2CPP binary level.

### 2. Technical Implementation & Binary Modifications

#### Target File: `lib/arm64-v8a/libil2cpp.so`

| Target Function                                                              | Offset      | Original Bytes                                    | Injected Replacement                                                                  | Effect                                |
| ---------------------------------------------------------------------------- | ----------- | ------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------- |
| `PlayerData.get_AdsDisabled`                                                 | `0x23e0e00` | `00 b0 40 39 c0 03 5f d6`                         | `20 00 80 52 c0 03 5f d6` (`mov w0, #1; ret`)                                         | Forces VIP ad-free status to `true`.  |
| `BlackjackAds.TryShowInterstitial`                                           | `0x243ce44` | `ff 43 02 d1 e9 23 04 6d`                         | `00 00 80 52 c0 03 5f d6` (`mov w0, #0; ret`)                                         | Prevents interstitial triggers.       |
| `BlackjackAds.ShowInterstitial`                                              | `0x243d290` | `ff 43 02 d1 fe 33 00 f9 f6 57 07 a9 f4 4f 08 a9` | `e0 03 1f aa e1 03 1f aa e2 03 1f aa e3 03 1f aa c0 03 5f d6` (`mov x0-x3, xzr; ret`) | Returns empty ad show result.         |
| `Tripledot.Ads.AdManager.RequestInterstitial`                                | `0x450c9d4` | `ff 83 01 d1`                                     | `c0 03 5f d6` (`ret`)                                                                 | No-ops mediation ad initialization.   |
| `Tripledot.Ads.AdManager.RequestRewardedVideo`                               | `0x450f5ec` | `ff 83 01 d1`                                     | `c0 03 5f d6` (`ret`)                                                                 | No-ops mediation ad request.          |
| `Tripledot.Ads.AdManager.ShowBanner(int)`                                    | `0x4511730` | `fe 0f 1c f8`                                     | `c0 03 5f d6` (`ret`)                                                                 | No-ops mediation ad load.             |
| `Tripledot.Ads.AdManager.ShowBanner()`                                       | `0x4511ba4` | `fe 0f 1e f8`                                     | `c0 03 5f d6` (`ret`)                                                                 | No-ops mediation ad load callback.    |
| `Tripledot.Ads.AdManager.ShowInterstitial(String)`                           | `0x450dcfc` | `ff 83 01 d1`                                     | `mov x0-x3, xzr; ret` (20 bytes)                                                      | Returns empty ad show result.         |
| `Tripledot.Ads.AdManager.ShowInterstitial(InterstitialPlacement)`            | `0x450dd9c` | `ff 03 01 d1`                                     | `mov x0-x3, xzr; ret` (20 bytes)                                                      | Returns empty ad show result.         |
| `Tripledot.Ads.AdManager.ShowInterstitial(InterstitialPlacement, IAdUnit)`   | `0x450ddd4` | `ff 83 02 d1`                                     | `mov x0-x3, xzr; ret` (20 bytes)                                                      | Returns empty ad show result.         |
| `Tripledot.Ads.AdManager.ShowRewardedVideo(String)`                          | `0x45100f0` | `ff 83 01 d1`                                     | `mov x0-x3, xzr; ret` (20 bytes)                                                      | Returns empty ad show result.         |
| `Tripledot.Ads.AdManager.ShowRewardedVideo(RewardedVideoPlacement)`          | `0x4510190` | `ff 03 01 d1`                                     | `mov x0-x3, xzr; ret` (20 bytes)                                                      | Returns empty ad show result.         |
| `Tripledot.Ads.AdManager.ShowRewardedVideo(RewardedVideoPlacement, IAdUnit)` | `0x45101c8` | `ff 83 02 d1`                                     | `mov x0-x3, xzr; ret` (20 bytes)                                                      | Returns empty ad show result.         |
| `LevelUpRewardScreen.watchAnAdContainer`                                     | `0x2429ba0` | `21 00 80 52` (`mov w1, #1`)                      | `e1 03 1f 2a` (`mov w1, wzr`)                                                         | Sets container visibility to `false`. |

---

## Patch: Remove Tracking and Analytics

- **Name:** Remove Tracking and Analytics
- **Target Package:** `com.tripledot.blackjack`
- **Supported Versions:** `2.24.01`
- **Default State:** `true` (Enabled by default)
- **Type:** Raw Binary / Asset Patch (`rawResourcePatch`)
- **Dependencies:** None

### 1. Motivation & Purpose

Tripledot Blackjack embeds extensive third-party and first-party analytics libraries to record player interactions, game outcomes, hardware profiles, device IDs, and crash dumps. The **Remove Tracking and Analytics** patch injects ARM64 early returns (`ret`) into all native entry points across all six telemetry systems.

### 2. Technical Implementation & Binary Modifications

#### Target File: `lib/arm64-v8a/libil2cpp.so`

Every target is patched with the ARM64 return opcode `c0 03 5f d6` (`ret`):

1. **Tripledot Proprietary Analytics:**
   - `Tripledot.Analytics.Analytics.SendEvent` (`0x4576158`)
   - `Tripledot.Analytics.Analytics.SendEventInternal` (`0x4576200`)
   - `Tripledot.Analytics.Analytics.SendToSinks` (`0x4576e60`)
2. **Google Firebase Analytics:**
   - `Firebase.Analytics.FirebaseAnalytics.LogEvent` overloads (7 entry points): `0x2493734`, `0x2493874`, `0x24939c4`, `0x2493b04`, `0x2493c44`, `0x2493d54`, `0x2493db8`
3. **Firebase Crashlytics:**
   - `Firebase.Crashlytics.Crashlytics.Log` (`0x24be828`)
   - `Firebase.Crashlytics.Crashlytics.LogException` (`0x24be970`)
   - `Firebase.Crashlytics.Crashlytics.LogExceptionAsFatal` (`0x24be9d8`)
4. **Adjust Telemetry & Attribution:**
   - `AdjustSdk.Adjust.InitSdk` (`0x23b0c6c`)
   - `AdjustSdk.Adjust` tracking and subscription paths (5 entry points): `TrackEvent` (`0x23b2b9c`), `TrackAdRevenue` (`0x23b51bc`), `TrackAppStoreSubscription` (`0x23b5e88`), `TrackPlayStoreSubscription` (`0x23b5ef0`), `TrackThirdPartySharing` (`0x23b675c`)
5. **AppsFlyer Marketing Analytics:**
   - `Tripledot.Analytics.AppsFlyerAnalyticsSink.Initialize` (`0x4584d38`)
6. **Unity Engine Analytics:**
   - `Unity.Services.Analytics.AnalyticsService.Initialize` (`0x4a09928`)

---

## Patch: Remove Internet Permissions

- **Name:** Remove Internet Permissions
- **Target Package:** `com.tripledot.blackjack`
- **Supported Versions:** `2.24.01`
- **Default State:** `true` (Enabled by default)
- **Type:** XML Resource Patch (`resourcePatch`)
- **Dependencies:** None

### 1. Motivation & Purpose

The app's Internet permission permits all outbound and inbound network communication. The **Remove Internet Permissions** patch removes the request so Android denies the app network access. Its **Remove Broken Screens** option is enabled by default and removes the Settings and Daily Challenge Help Center buttons, whose Zendesk content cannot load without Internet access.

### 2. Technical Implementation

The patch edits `AndroidManifest.xml` through the XML DOM and removes every `uses-permission` or `uses-permission-sdk-23` declaration whose `android:name` is `android.permission.INTERNET`. It reads the Android namespace attribute with a prefix-preserving fallback and fails fast when no matching declaration exists, preventing a version mismatch from silently producing an incomplete patch.

When **Remove Broken Screens** is enabled, the patch changes the serialized `m_IsActive` flag from `true` to `false` for both `Button_HelpCenter` Unity `GameObject` instances in `assets/bin/Data/sharedassets0.assets.split71`. Active-state byte offsets are deterministically discovered and verified across game updates using `apk-lab unity <artifact> --gameobject Button_HelpCenter`. It accepts an already-disabled button and fails if the expected active-state byte differs.

---

## Patch: Remove Notifications

- **Name:** Remove Notifications
- **Target Package:** `com.tripledot.blackjack`
- **Supported Versions:** `2.24.01`
- **Default State:** `true` (Enabled by default)
- **Type:** XML Resource Patch (`resourcePatch`)
- **Dependencies:** None

### 1. Motivation & Purpose

Tripledot Blackjack requests Android notification access for promotional push alerts, chip reminders, and re-engagement messaging. The **Remove Notifications** patch removes the request so the operating system cannot grant or post those notifications.

### 2. Technical Implementation

The patch edits `AndroidManifest.xml` through the XML DOM and removes every `uses-permission` or `uses-permission-sdk-23` declaration whose `android:name` is `android.permission.POST_NOTIFICATIONS`. It reads the Android namespace attribute with a prefix-preserving fallback and fails fast when no matching declaration exists, preventing a version mismatch from silently producing an incomplete patch.

---

## Verification & Preconditions

1. Target application must be **Blackjack** (`com.tripledot.blackjack`), version `2.24.01`, signed by SHA-256 certificate `32e1c2b4c9ab0189d3e4e1c67806e6f4fc454aa758a74ccaedda8a309aa6b205`.
2. Target binary `lib/arm64-v8a/libil2cpp.so` must exist and match expected prologue byte sequences at all declared offsets.
3. Build verification: `./gradlew :patches:buildAndroid clean --no-daemon`.
4. Metadata verification: `./gradlew generatePatchesList` confirms all six patches serialize correctly.
