# Troubleshooting

## Related Guides

- [Memory Troubleshooting](MEMORY_TROUBLESHOOTING.md), diagnosing high memory usage and renderer leaks.

## Log Files

Fluux writes daily-rotating log files automatically, named `fluux.YYYY-MM-DD.log` (one per day), in the `daily` folder inside its log folder. These are useful for diagnosing connection issues, crashes, or unexpected behavior.

There Fluux keeps the 14 latest daily logs and removes older ones on the first line it writes after starting and on the first line of a new day. It removes nothing while another Fluux process, such as a development build or a launch whose `--log-file` points into that folder, is writing there, so more logs can accumulate until one runs alone. Logs dated after today, left by a clock change, are kept and not counted. The only logs removed are files named exactly `fluux.YYYY-MM-DD.log`, so a renamed copy stays. To see which processes are writing there, Fluux also keeps small `.fluux-prune.lock` and `.fluux-writer-<id>.lock` files in that folder, and removes the writer files left over by processes that have ended. On Windows it also holds a `.fluux-pin-<id>.tmp` file open there, removed as it closes.

Daily logs that earlier versions wrote directly in the log folder stay where they are and are never removed. A launch with `--log-file` never removes logs, and a folder of your own chosen that way is not pruned. If the option points into `daily`, a later ordinary launch applies the 14-log limit to the logs written there. If `daily` is a link or junction to another folder, nothing is removed.

Where Fluux cannot protect the file it writes (`daily` is a link, the folder cannot take lock files or was replaced while Fluux was starting, or the day's log name is itself a link), it logs to `fluux.YYYY-MM-DD.kept.log` instead. Fluux never removes those files, so include them when you share your logs. If that name cannot be opened safely either, Fluux starts without writing a log file and says so on standard error.

### Save Diagnostics for a Bug Report

In the desktop app, open **Settings → Storage**, expand **Troubleshooting** and press **Save diagnostics…** under **Logs**. It writes one text file you choose, holding the export time, the setup line and the last 7 days of logs (by UTC date). Those include the `.kept.log` files and, while Fluux logs to `daily`, the daily logs earlier versions wrote directly in the log folder; links are left out. If `daily` is itself a link or junction, only the `.kept.log` files are taken from where it leads, since those are the only ones Fluux writes there. It only reads the log folders. Saving over any of these log files is refused. Chat and server addresses are replaced by `addr:` tokens that are the same within one file and differ between files. Room names, nicknames and other free text can remain, so **review the file before you share it**. Nothing is uploaded.

Each start also writes these lines to the log:

- `[Environment]`: app version and commit, package kind, OS, processors, total and available memory, WebView2 or WebKitGTK version, display count and, on Linux, the session type, the GTK backend, the graphics driver and the graphics variables. A fact that cannot be read says `unknown`.
- `[StartupDiagnostics]`: webview capabilities, pixel ratio, window size and WebGL renderer.
- `[StoreDiagnostics]`: after sign-in and room joins, the virtualization setting and counts of conversations, joined rooms and contacts.

New desktop connection diagnostics omit WebSocket URL credentials, paths, query strings, and fragments from the log files and verbose output. Older log lines are not rewritten. Chat and server addresses and other private data may still be present. Send raw logs only if the export cannot be made, for example when the app does not start, and review them first.

### Default Log Locations

| OS      | Path                                                  |
|---------|-------------------------------------------------------|
| macOS   | `~/Library/Logs/net.processone.fluux/daily/`          |
| Linux   | `~/.local/share/net.processone.fluux/logs/daily/`     |
| Linux (Flatpak) | `~/.var/app/net.process_one.fluux/data/net.processone.fluux/logs/daily/` |
| Windows | `%LOCALAPPDATA%\net.processone.fluux\logs\daily\`          |

You can also open the log directory from the app menu: **Reveal Logs in Finder** (macOS) or **Open Logs Folder** (Windows). It shows the log folder with `daily` selected, so earlier logs are visible beside it.

### Slow-moment lines

Desktop builds write these lines without any setting, so a report of slowness can be read after the fact. They record no message content or addresses. A line shows what happened around a slow moment; it does not by itself identify the cause.

| Line | Written when | What it carries |
|------|--------------|-----------------|
| `[ScrollGesture]` | A message-list gesture had a frame gap of 50 ms or more, or took 100 ms or more to first move (at most one per 5 s) | Duration, time to first movement, input kind and count, wheel unit and median size, frame count, worst and 95th-percentile frame gap, frames over 50 ms, scroll writes by cause, row re-measures, mounted rows, resident messages and size class, whether a history load, a live arrival or a follow-newest run overlapped, slow gestures skipped since the previous line |
| `[ScrollSummary]` | 10 minutes after a first gesture, covering that window | Gesture and slow-gesture counts, frame gaps in buckets (under 20, 20-50, 50-100, 100-250, 250 ms and over), worst gap, median and 95th-percentile time to first movement |
| `[LongFrame]` | Windows only (WebKit does not report long frames): a frame took 150 ms or more, or 50 ms or more during a reported gesture (at most one per 2 s) | Duration, blocking time, time before rendering, attributed script time, style and layout time, forced layout time, and the heaviest script's file and function |
| `[Resources]` | Linux and Windows: at start, every 10 minutes, and beside a slow line (at most one a minute) | Fluux's resident memory (and swapped memory on Linux), the web engine's processes and their resident memory, total and available system memory, swap (Linux) or page file (Windows) size and use |
| `[SlowStage]` | A store operation took 100 ms or more, or a cache read or conversation or room opening was awaited that long (at most one per 5 s for each) | Stage name and duration. `persist` and `mergeArchive` are time the interface was blocked; `cacheLoad:chat`, `cacheLoad:room`, `roomOpen:chat` and `roomOpen:room` are waiting time, during which it may have stayed responsive |

### Reading a slow cached room switch

Look for `[SlowStage] stage=roomVisible:room`. It covers activation through the first frame with a message bubble in the viewport. It can cross the 100 ms threshold even when the SDK's `roomOpen:room` wait finishes sooner. The two lines overlap and have separate five-second cooldowns.

```text
[SlowStage] stage=roomVisible:room durationMs=218 slowest=reactCommitWait cacheMs=49 otherActivationMs=3 reactCommitWaitMs=141 visibleFrameWaitMs=25 reactRenderMs=na
```

- `slowest` names the longest elapsed interval. `otherActivationMs` covers the store work outside the cache loads, including read-position handling.
- `cacheMs` totals the latest-window load and any second load around the read position, including queueing and publication. Background catch-up reads are excluded.
- `reactCommitWaitMs` runs from the store releasing cached messages to the first React layout effect with mounted message bubbles. It includes scheduling and commit work. In this example, investigate the list mount first.
- `visibleFrameWaitMs` runs from that commit to the browser's first positive viewport intersection for a message bubble. This estimates the first visible frame. It cannot tell when the display presented pixels.
- `reactRenderMs` sums React Profiler render durations for the room timeline during the switch. It overlaps the other intervals. Standard release builds report `na` because React disables profiling.

The sampler skips rooms with no messages at release, drops superseded or backgrounded switches and stops waiting after 15 seconds. The demo enables it with `?slowMoments=1`.

### Timing chat switching in Fluux Messenger Dev

Fluux Messenger Dev emits a local `[ChatOpenTiming]` record when you open a direct chat from the sidebar, pinned or not, or from a top-bar pin. The `pinned` field distinguishes the two chat states. It does not emit this record in a release build. To compare two chats, open each from the same starting conversation and match the click times to the log entries. The log gives each chat a number for the current app session and never includes names, addresses, message or archive IDs, or message content.

`headerMs` and `firstContentMs` start at the click. They end at the first animation frame in which the target header or a message bubble in the target chat's viewport can paint. An unread divider or history-gap marker alone does not count. `activationMs` ends when the SDK releases the chat to the view, and `firstResidentMs` ends when the SDK first has message data at or after release. These are elapsed times from the click, not amounts to add together.

`renderMs` covers scheduling, layout and rendering after release only if the message window at release stays in place. Otherwise it is `null`: an empty or replaced window can make the wait for data indistinguishable from rendering. `cacheMs` totals the activation's latest and around-position cache reads. `readContextMs` covers resolving a synced read position, including `archiveProviderMs` when it runs. The provider can fetch, decrypt and store messages, so its duration is not network time. `archivePending` marks a provider that had not finished when the app stopped waiting. A superseded or timed-out open can have no visible-content measurement.

When a synced read marker is involved, compare two consecutive opens of the same numbered chat in the same session.

- `marker` is the state when the chat becomes active. `resolved` means the read pointer matches the original marker. `cleared` means no marker remains pending but the pointer differs or is unavailable, for example when a newer local position wins. `pending` means the original marker is still waiting. `replaced` means another marker is pending. `markerLabel` identifies the pending marker or, if none remains, the original one. `pointerLabel` identifies the resulting archive position when available.
- `archiveSteps` lists the work inside the blocking provider in order. Each `lookup` shows the target cursor, the starting pointer if addressable and whether a known gap extends past that pointer. Labels are temporary numbers. A label can change after eviction from the 512-entry table.
- Compare `iq` steps by `query`, `cursor` and `max`. The account-wide `before` and `after` (or `oldest`) probes locate the marker. `anchor.reused` indicates whether that proof was cached. An `anchor.result` of `correction`, `reaction`, `retraction` or `link-preview` identifies a change to another message. A direct chat can resolve these actions from its local archive journal without a network probe. Fluux drops that marker without moving the read position and reuses the result on redelivery in the same session. A `forward` query fetches a page of this chat after its cursor. Identical forward steps on successive opens mean the page was requested again. If the click joins a prefetch, only steps that start during the wait are shown. Background catch-up after activation is excluded.
- Each step's `ms` runs until the next step or the end of the wait. IQ time includes sending, receiving rows, and waiting for the final reply. The following `parse-decrypt` step reports the returned row count. `modifications`, `reconcile` and `save` separate local work. Check `finish.result` for outcomes such as `saved`, `save-failed`, or `boundary` (the local position was sufficient). With `archivePending: true`, the last duration covers only the observed part of the wait.

### Overriding the Log Directory

Use the `--log-file=PATH` command-line option to write logs to a custom location:

```bash
fluux-messenger --log-file=/tmp/fluux-debug/fluux.log
```

### Verbose Logging

For more detailed output on stderr:

```bash
fluux-messenger --verbose          # Verbose logging (no XMPP traffic)
fluux-messenger --verbose=xmpp    # Verbose logging including XMPP packets
```

You can also set the `RUST_LOG` environment variable to override the log filter:

```bash
RUST_LOG=debug fluux-messenger
```

## Linux Graphics Acceleration

On most Linux systems, Fluux turns accelerated compositing off in WebKitGTK, so the interface is painted on the CPU. This avoids a crash on some Wayland systems, `Error 71 (Protocol error) dispatching to Wayland display`, which can stop the window from opening ([tauri-apps/tauri#10702](https://github.com/tauri-apps/tauri/issues/10702)).

For the same reason, costly visual effects such as large shadows are off by default on Linux. If you turned them on in **Settings → Performance → Visual effects** and scrolling is slow, turn them off again.

### AMD and Intel graphics cards

If you have never used the setting, Fluux tries acceleration by itself at the first start and asks whether to keep it. It does so only when:

- every graphics card uses the `amdgpu`, `i915` or `xe` driver. A laptop that also has an NVIDIA card is left alone;
- your user can draw with a card, through `/dev/dri/renderD*`;
- `LIBGL_ALWAYS_SOFTWARE`, `FLUUX_GPU` and the WebKitGTK variables below do not say otherwise.

If you do not press **Keep**, or the start fails, Fluux paints on the CPU from the next start and does not try by itself again.

### Turning it on yourself

If the interface is slow on another computer with a working GPU driver, you can try acceleration:

1. Open **Settings → Performance**, turn on **Graphics acceleration (experimental)** and press **Restart**.
2. When Fluux asks whether to keep it, press **Keep** if the window looks right and scrolling is smooth.

This is experimental:

- It has not been measured on a real GPU, so it may not help.
- It can bring the Wayland crash back. WebKitGTK 2.54.2 fixed one cause, seen with NVIDIA drivers, but a newer version does not guarantee that your system is unaffected.
- Without a hardware OpenGL driver, for example in many virtual machines, it makes scrolling much slower.

### If Fluux does not open or the window is blank

Start Fluux again. If a start with acceleration did not finish, or you did not press **Keep** after the first one, Fluux turns acceleration off and says so. With a blank window, close it first: until you press **Keep**, closing the window quits Fluux instead of hiding it in the tray. If you already pressed **Keep**, quit from the tray icon or log out.

A start counts as finished once the interface has been up for five seconds, or when you quit normally after it appeared. If Fluux crashes later than that, start it once with `FLUUX_GPU=0` and turn the setting off:

```bash
FLUUX_GPU=0 fluux-messenger
```

The choice is saved in `graphics-acceleration.json`, in `~/.config/net.processone.fluux/`, or `~/.var/app/net.process_one.fluux/config/net.processone.fluux/` with the Flatpak. Without that file, Fluux decides again from your graphics card. To keep acceleration off, turn the setting on and off again, or put `"off"`, with the quotes, in the file.

### Choosing for one launch

The `FLUUX_GPU` variable decides for one launch and leaves the saved setting alone. Quit Fluux completely first: while it is running, a second launch only brings its window forward and ignores the variable.

```bash
FLUUX_GPU=1 fluux-messenger --verbose
```

With the Flatpak:

```bash
flatpak run --env=FLUUX_GPU=1 net.process_one.fluux --verbose
```

| `FLUUX_GPU` | Effect |
|-------------|--------|
| Not set | The saved setting decides, or the graphics card if the setting was never used. When acceleration is off, Fluux sets `WEBKIT_DISABLE_DMABUF_RENDERER=1`. |
| `1` | Fluux sets no WebKitGTK variable, and WebKitGTK uses acceleration if it can. |
| `0` | Fluux also sets `WEBKIT_DISABLE_COMPOSITING_MODE=1`. This can help with a grey window or `EGL_BAD_PARAMETER` errors on WebKitGTK older than 2.44; later versions already paint on the CPU by default. |

Any other value counts as not set. The older `FLUUX_DISABLE_GPU` still works like `FLUUX_GPU=0`, whatever its value, and wins if both are set.

WebKitGTK variables you exported yourself still apply. If `WEBKIT_DISABLE_DMABUF_RENDERER` or `WEBKIT_DISABLE_COMPOSITING_MODE` is set to anything but `0`, acceleration stays off, whatever the setting or `FLUUX_GPU=1` says. Settings names the variable that decides.

`--verbose` prints the choice at startup under `WebKitGTK GPU settings`, and the log has it on a `[Graphics]` line. "Requested" means that Fluux did not turn acceleration off; WebKitGTK can still refuse it. Both also name the graphics driver, such as `amdgpu`, `i915` or `nvidia` with its version. The driver and the variables are also in the `[Environment]` log line. If you report a result, say whether scrolling improved and attach [diagnostics](#save-diagnostics-for-a-bug-report).
