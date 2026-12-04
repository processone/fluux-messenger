# Troubleshooting

## Related Guides

- [Memory Troubleshooting](MEMORY_TROUBLESHOOTING.md), diagnosing high memory usage and renderer leaks.

## Log Files

Fluux writes daily-rotating log files automatically, named `fluux.YYYY-MM-DD.log` (one per day). In its default log folder Fluux keeps at most 14 files and removes older ones at startup and at the daily rotation; a folder chosen with `--log-file` is not pruned. These are useful for diagnosing connection issues, crashes, or unexpected behavior.

### Save Diagnostics for a Bug Report

In the desktop app, open **Settings → Storage**, expand **Troubleshooting** and press **Save diagnostics…** under **Logs**. It writes one text file you choose, holding the export time, the setup line and the last 7 days of logs (by UTC date). Chat and server addresses are replaced by `addr:` tokens that are the same within one file and differ between files. Room names, nicknames and other free text can remain, so **review the file before you share it**. Nothing is uploaded.

Each start also writes these lines to the log:

- `[Environment]`: app version and commit, package kind, OS, processors, total and available memory, WebView2 or WebKitGTK version, display count and, on Linux, the session type, the GTK backend and the graphics variables. A fact that cannot be read says `unknown`.
- `[StartupDiagnostics]`: webview capabilities, pixel ratio, window size and WebGL renderer.
- `[StoreDiagnostics]`: after sign-in and room joins, the virtualization setting and counts of conversations, joined rooms and contacts.

The log files themselves are not redacted. Send them only if the export cannot be made, for example when the app does not start, and look through them first.

### Default Log Locations

| OS      | Path                                                  |
|---------|-------------------------------------------------------|
| macOS   | `~/Library/Logs/net.processone.fluux/`                |
| Linux   | `~/.local/share/net.processone.fluux/logs/`           |
| Windows | `%LOCALAPPDATA%\net.processone.fluux\logs\`                |

You can also open the log directory from the app menu: **Reveal Logs in Finder** (macOS) or **Open Logs Folder** (Windows).

### Slow-moment lines

Desktop builds write these lines without any setting, so a report of slowness can be read after the fact. Each is rate-limited and records no message content or addresses.

| Line | Written when | What it carries |
|------|--------------|-----------------|
| `[ScrollGesture]` | A message-list gesture had a frame gap of 50 ms or more, or took 100 ms or more to first move (at most one per 5 s) | Duration, input count, wheel/touch mode and median size, frame count, worst and 95th-percentile frame gap, scroll writes by cause, re-measures, rows, whether history was loading, items added, whether the list follows the newest message |
| `[ScrollSummary]` | 10 minutes after a first gesture, covering that window | Gesture and slow-gesture counts, frame gaps, writes and re-measures across the window, so mild lag shows as counts |
| `[LongFrame]` | A frame took 100 ms or more (WebView2 on Windows only; WebKit does not provide it) | Script, render and layout time, and the heaviest scripts by function and file |
| `[Resources]` | 30 s after start, then every 5 minutes (Linux and Windows) | Fluux's resident memory, plus its swapped memory (Linux) or private memory (Windows); web engine helper processes (Linux only); system total and available memory and swap |
| `[SlowStage]` | A store operation, cache read or conversation or room opening took 100 ms or more | Stage name (`persist`, `mergeArchive`, `cacheLoad:chat`, `cacheLoad:room`, `roomOpen:chat`, `roomOpen:room`) and duration |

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
