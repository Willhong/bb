# Android WebView rendering in Settings → Appearance

The Default palette becomes unreadable when switching from Light to Dark in Android WebView 109. The controls stay interactive. Choosing Light again at the same coordinates restores the page. A second problem in landscape puts the sidebar toggle under the system clock.

## Reproduction

- [bb source at 1df26c3](https://github.com/get-bb/bb/tree/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34), production web build, Android development shell, local mobile E2E backend, Node 25.9.0.
- Clean Android 13 AOSP emulator, [AOSP WebView 109.0.5414.123](https://android.googlesource.com/platform/external/chromium-webview/+/259ec8d2ad6dd574a7e6de96b317a80de87c227b), system appearance Light, gesture navigation, landscape. The emulator uses a 1280 × 800 test viewport at 240 dpi. Android demo mode fixes the status bar clock at 10:00.
- Follow the [local Android build and pairing instructions](https://github.com/get-bb/bb/blob/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34/apps/mobile/README.md#android-local-apk-and-verification). Use `pnpm exec turbo run build --filter=@bb/app` to build the web UI and `BB_MOBILE_E2E_SERVE_APP=1 pnpm exec turbo run e2e:mobile-backend --filter=@bb/integration-tests` to serve it. Check the active WebView with `adb shell dumpsys webviewupdate`.
- Open **Settings → Appearance** in the web UI. Leave **Palette** on **Default**. Choose **Light**, then **Dark**, keeping Android in Light mode.

## Screen captures

Each image shows the same top portion of the emulator screen. Look at the top-left clock and the menu button in Light mode. The white panel under the status bar in the original Dark capture is the observed failure.

| Mode | [Main](https://github.com/get-bb/bb/commit/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34) | [With the fix](https://github.com/Willhong/bb/commit/f990386a51c78c380ceca95a85db97dbcd47f288) |
| --- | --- | --- |
| Light | ![Clock and sidebar button overlap](before-light.png) | ![Sidebar button below the clock](after-light.png) |
| Dark | ![Settings disappear against a white surface](before-dark.png) | ![Settings and sidebar controls are visible](after-dark.png) |

## Color isolation

Android UI Automator still identified **Theme** and **Palette** while Settings appeared blank. To isolate the color computation, a separate offline Android WebView loaded the production CSS with the same HTML and body classes, a single button and no application JavaScript. These are the results of reading `getComputedStyle(document.body)` and the button color.

| Build | Mode | Body background | Body and button text |
| --- | --- | --- | --- |
| Main | Light | `rgba(0, 0, 0, 0)` | `rgb(0, 0, 0)` |
| Main | Dark | `rgba(0, 0, 0, 0)` | `rgb(255, 255, 255)` |
| With fix | Light | `rgb(255, 255, 255)` | `rgb(51, 51, 51)` |
| With fix | Dark | `rgb(21, 21, 21)` | `rgb(193, 193, 193)` |

Both `CSS.supports("color", "oklch(50% 0.1 240)")` and `CSS.supports("color", "color-mix(in oklab, red, blue)")` returned false in WebView 109. In Chromium 158 both returned true and the original and patched stylesheets gave identical foreground, background, button, sidebar and border values in both modes.

The [dark palette](https://github.com/get-bb/bb/blob/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34/apps/app/src/components/ui/theme.css#L742-L767) sets the dark color scheme and defines colors using these functions. The [body](https://github.com/get-bb/bb/blob/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34/apps/app/src/components/ui/theme.css#L943-L954) consumes the resulting variables. Unsupported functions invalidate the declarations at computed-value time. White text over a transparent background disappears on the light native surface.

## Insets

The emulator's status bar occupied the first 36 pixels, as measured with `adb shell dumpsys window`. The sidebar toggle's vertical bounds from UI Automator were 15–57 pixels before the patch and 51–93 pixels afterwards. The [Android shell sends both insets](https://github.com/get-bb/bb/blob/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34/apps/mobile/src/screens/webview/ProfileWebViewScreen.tsx#L276-L292). The [web reporter](https://github.com/get-bb/bb/blob/1df26c3a8407b0ceae6ea0276e3961e7ccfc0b34/apps/app/src/lib/native-shell/NativeShellReporter.tsx#L15-L29) used only the bottom value.

This test covers a working Android shell that can load and interact with the page. It does not establish support for older JavaScript engines or explain every blank WebView.

> AGENT GENERATED
