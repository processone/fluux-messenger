# Desktop window app bar

The app bar is the full-width strip across the top of the authenticated layout
(`apps/fluux/src/components/AppBar.tsx`). It hosts navigation and the
platform-specific window chrome described below.

## Why it exists

On macOS the window uses `titleBarStyle: "Overlay"` (see
`src-tauri/tauri.macos.conf.json`), so the native traffic lights are painted on
top of the webview. The lights span ~54-67px wide, but the icon rail is only
~48px, so the green light used to spill across the rail/header color seam and
look detached. Rather than widen the rail (wasted space) the app bar gives the
lights a full-width surface to sit on, and reuses that otherwise-empty chrome
for navigation and the command palette.

## What it contains

- History **back / forward** arrows, call React Router `navigate(-1)` /
  `navigate(1)`, the same history the keyboard already drives. Back is disabled
  at the first history entry (`window.history.state.idx === 0`); forward is
  enabled after stepping back within the history tracked by the mounted bar.
- A right-aligned **command-palette shortcut pill** opening the `commandPalette`
  modal (⌘K on macOS, Ctrl+K elsewhere). The frameless Windows app bar has no
  pill or visible title, even without pins; Ctrl+K still opens the palette.
- The frameless Windows app bar still sets the **native window title** for the
  taskbar, Alt+Tab and accessibility: "Fluux Messenger", followed by the name of
  the open conversation or room ("Fluux Messenger — Team Chat"). Pinning and
  resizing do not change it. Settings, message-request previews and panes
  without a named conversation use the bare app name. Leaving the authenticated
  layout resets the native title to that name.

- **Pinned conversation chips** right after back/forward: avatar, name and the
  sidebar's unread signals, with the open conversation highlighted. Contact pins
  also show the sidebar's live presence pill, including in the `+N` menu. Room
  pins do not show presence. A click opens the conversation as the command
  palette does. The bar uses the same synced account pins as Messages and Rooms.
  Right-click or
  Shift+F10 on a chip offers Unpin, Move left and Move right; pointer-event drag
  also reorders (HTML drag and drop is blocked by
  the Tauri window on Windows). Chips that do not fit fold into a `+N` menu so
  at least 160 px of bar stay free to drag the window, except in the narrowest
  macOS window (360 px), where the `+N` button alone leaves 102 px
  (`utils/pinnedBar.ts` estimates chip widths; the chip row then measures
  itself and folds one more chip while it overflows). On Windows the space
  after the pins stays empty for dragging. Alt+P (Option+P on macOS) pins or
  unpins the conversation on screen wherever the bar shows; it matches the
  physical key and works while typing.
  Ctrl/Cmd+1 to 9 open pins 1 to 9 in the desktop app only. A chip's tooltip shows its
  current shortcut when it has one. The Pinned conversations section of Keyboard
  Shortcuts lists the available pin commands. The bar is absent on touch and
  narrow web windows, but sidebar pinning still works.

Settings is intentionally **not** in the bar, it already lives in the sidebar
rail, so duplicating it would be redundant. The account/identity panel likewise
stays at the **bottom of the sidebar** (`Sidebar.tsx`) on desktop, web and wider
layouts, where the rail also stays. On a native phone in the one-pane layout the
rail and that footer give way to a bottom navigation bar, and the same account row
moves to the top of its **More** list (`BottomNav.tsx`).

On macOS the bar reserves `TRAFFIC_LIGHT_INSET` (84px) at its start so the back
arrow never overlaps the native traffic lights.

**Vertical centring of the traffic lights** is handled by registering
`tauri-plugin-decorum`, whose `on_window_ready` hook parks the dots at a *fixed*
inset (dot centre ~20px from the window top) and keeps them there across resize.
decorum hardcodes that inset, `set_traffic_lights_inset(x, y)` is overridden by
the on-ready hook and `create_overlay_titlebar()` injects a conflicting titlebar,
so we call neither. Instead the bar height (`h-10` / 40px) is chosen so the
fixed ~20px dot centre lands in the bar's middle. **Changing the bar height
means re-checking the dot alignment** on a real macOS build.

## Platform behaviour

| Platform           | Window controls            | App bar |
| ------------------ | -------------------------- | ------- |
| macOS (Tauri)      | Native traffic lights overlay the bar's start; bar is the drag region. `TRAFFIC_LIGHT_INSET` keeps controls clear of the dots. | Yes |
| Windows (Tauri, frameless) | The app draws minimize, maximize/restore and close at the bar's inline end | Yes, as the window's title bar |
| Windows (Tauri, decorated) | Native title bar and controls above | Yes, as a toolbar with the palette pill |
| Linux (Tauri)      | Native GTK header above     | Yes, as a toolbar below it (left edge free) |
| Web (desktop)      | None                        | Yes (drag attrs inert) |
| Web (narrow or touch) | None                     | No: single-pane layout owns navigation  |

Outside the native desktop shell, gating is `useIsDesktop()` (≥768px, the `md`
breakpoint) **and** `useHasHover()`
(`(hover: hover) and (pointer: fine)`, a real mouse/trackpad). The hover gate
keeps the bar hidden on touch devices even when they're wide: a phone in
landscape (>768px) or a tablet stays bar-less, since its mouse-sized controls
would be hard to tap and the single-pane touch affordances own navigation
there. Native desktop windows share a 360px minimum width, so they can cross
below the 768px breakpoint and use the single-pane layout. The app bar still
remains present at every width in the native desktop shell: macOS needs it as
the surface behind the overlaid traffic lights, Windows needs it as the title
bar, and Linux retains its desktop navigation and drag region.

## Conversation pins on any screen

Right-click or press and hold a chat or room in its list, or open the current
conversation's header menu. Choose **Pin chat** or **Pin room**. The same menu
can unpin it. Pins are stored once per account in a [private synced list](XEP-PINNED_CONVERSATIONS.md),
with a local copy for offline use and servers without support.

Messages puts pinned chats first, below any request banner. Rooms puts pins at
the top of their own section: pinned joined rooms count in Joined, and pinned
bookmarks count in Bookmarked until you join them. Pins scroll with the other
rows. Reordering the app-bar chips also changes their order in the sidebar.
Archived chats keep their place in Archive, and an unjoined room without a
bookmark does not get a row until it is eligible again.

## Close the active conversation

In the desktop app, press ⌘W on macOS or Ctrl+W on Linux and Windows to
return to the Messages or Rooms list without closing the window. In a split
window, the list stays visible beside the empty pane. Reopen the chat or room
to continue your draft. The shortcut leaves menus, dialogs, edits, private
replies and staged files alone. On macOS, use the Window menu’s Close item or
the red button to hide the window. Browser tabs keep their own close shortcut.

## Windows: the bar is the title bar

On Windows the window is created without a native frame
(`src-tauri/tauri.windows.conf.json`, `decorations: false`), so the bar is the
only strip at the top of the window. It uses the app's sidebar theme color.

- **The platform config restates the whole window entry.** Tauri lays a platform
  config over the base one as a JSON Merge Patch, which replaces arrays
  wholesale: an entry holding only `decorations` would drop the size, minimum
  size and background. `windowResponsiveContract.test.ts` checks that the
  effective Windows entry is the base entry plus `decorations: false`.
- **The window itself decides.** `platform/windowChrome.ts` asks the window
  whether it is decorated and sets `data-window-chrome="custom"` on `<html>`
  only when it is not. A WebView reload keeps its native window, so detection
  resets its title to the app name before the authenticated bar can name another
  conversation. A rejected title write does not suppress the window buttons.
  Deleting the Windows config brings the native frame back with no second set
  of buttons and leaves its title alone.
- **Window buttons have one mount point.** `WindowControls` is rendered at the
  root (`main.tsx`), outside the app tree and its error boundary, fixed to the
  top inline-end corner above every layer. The sign-in screen, the reconnect
  spinner and the crash-recovery screen have no app bar and still get them. The
  bar only reserves their width. They are hidden in fullscreen.
- **Close calls `close()`, never `destroy()`.** `close()` raises
  `CloseRequested`, where the native side applies the "keep in the system tray"
  preference. `destroy()` skips it.
- **The saved window state never carries the frame.** The window-state plugin
  is registered without its decorations flag (`persisted_window_state()` in
  `src-tauri/src/window_behavior.rs`). A state file written by an earlier build
  that still had a native frame would otherwise put that frame back on every
  launch, and the app would then show its native-frame layout.
- **The drag region is native.** `.window-drag-region` becomes
  `app-region: drag`, which WebView2 treats as a real caption: drag, drag to
  snap, double-click to maximize, system menu on right-click. A drag box
  swallows clicks inside its bounds whatever is painted over it, and its
  descendants inherit it, so controls in a drag region and floating layers
  (menus, dialogs) are explicitly `no-drag` (see `index.css`). Screens without
  the bar get a strip of their own: `TitleBar` in `App.tsx`, and one inside the
  crash-recovery screen.
- **Overlays stop below the strip.** Full-window overlays use
  `.fixed-below-titlebar` instead of `fixed inset-0`. Over the strip they would
  put their own top controls under the window buttons and inside the drag
  region. The inset comes from `--fluux-window-titlebar-height`: `2.5rem` with
  custom chrome, zero otherwise. Viewport-relative overlay spacing and size
  budgets subtract that inset in CSS; `useModalViewport` only responds to the
  on-screen keyboard and does not impose a title-bar-driven panel height or
  overflow policy.
- **Floating layers use the same top bound.** `hooks/floatingViewport.ts` owns
  the usable viewport bounds for anchored menus, context menus, tooltips and
  composer popovers. Its height limit leaves tall floating menus scrollable
  below the strip. `TouchMenu` measures its inset overlay bounds directly.
  These title-bar adjustments are inactive when the inset is zero.
- **The exposed bar remains window chrome during a modal.** App-bar navigation
  and command-palette clicks are blocked while a modal is open; the window
  buttons remain available.

Not included: the Snap Layouts flyout on maximize-button hover. Windows shows it
only for a window that answers `HTMAXBUTTON` to a hit test, which the page
cannot do. Drag to a screen edge, `Win`+arrows and `Win`+`Z` are unaffected.
Fluux does not synthesize global `Win`+`Z` keystrokes to imitate the flyout:
focus can move before global input reaches its intended window. Hover integration
is a separate Windows-native follow-up if users request it.

Linux keeps its native GTK header. Client-side decorations are a known sore
spot there: an open stale hit-test bug after hide→show
(`src-tauri/src/main.rs`, upstream tauri#11856 / tao#1046), and going
borderless across GNOME/KDE/tiling WMs adds resize-border, snapping and
decoration-negotiation problems on top of it.
