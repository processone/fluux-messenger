# Demo Mode

Fluux includes a demo mode that renders the full UI with realistic fake data, without requiring an XMPP server. This is useful for taking screenshots, recording screen demos, and preparing marketing materials.

## Quick Start

```bash
npm run dev
```

Then open **http://localhost:5173/demo.html**

### URL Parameters

| Parameter  | Default | Description                                                                              |
|------------|---------|------------------------------------------------------------------------------------------|
| `tutorial` | `true`  | Set to `false` to disable tutorial tooltips (useful for video recording and screenshots) |
| `sound`    | `false` | Set to `true` to enable the notification sound (off by default so the scripted demo and automated runs stay silent) |

Example: **http://localhost:5173/demo.html?tutorial=false**

### iOS Simulator

On a Mac with the [experimental iOS prerequisites](DEVELOPER.md#experimental-ios-build),
run from the repository root:

```bash
npm run tauri:ios:init  # Once per checkout
npm run tauri:ios:demo -- "Simulator name"
```

**Fluux iOS Demo** runs the same demo in the native iOS WebView, including safe
areas and keyboard resizing. It uses a separate bundle identity and storage
from the connected iOS development app, and skips the tutorial. The command
embeds the demo in an unsigned simulator app, installs it, and launches it
without a Vite server. If exactly one simulator is already booted, the name
can be omitted. For hot reload, run `npm run tauri:ios:demo:dev`, select a
simulator in Xcode, and press Run. This is a development preview, excluded
from releases.

## What's Included

The demo populates the UI with:

- **5 contacts** with AI-generated avatars and mixed presence states (online, away, dnd, offline)
- **3 chat conversations** with message histories featuring:
  - Emoji reactions on messages
  - Message replies (XEP-0461)
  - Image attachment (screenshot)
  - PDF attachment
  - Video attachment
  - Link preview with Open Graph metadata (XEP-0422 Message Fastening)
- **Group chat rooms**: "Team Chat" (4 occupants, reactions, replies) and "Design Review"
- **1 password-protected room** ("Board"), bookmarked but not joined. The simulated
  service refuses a join without the password (`fluux`) exactly as a real one does,
  so the unlock path (401, password prompt, retry, and remembering the password for
  the next join) can be exercised without a server.
- **Live animations** that start after page load: typing indicators, incoming messages, and emoji reactions

### Showcase scene

`http://localhost:5173/demo.html?scene=showcase` loads curated marketing data (used for the README and release pictures) instead of the test fixture. It opens with **5 saved messages**, seeded through the same path as a person's save (`apps/fluux/src/demo/showcase/saved.ts`): Emma Ward "Venue confirmed…", Ava Reyes "Door code is 4827…" (an end-to-end encrypted chat), Liam Ross "Press kit…", Liam in Launch Crew "Livestream is ready…" and Olivia in Design Studio "Badges are printed…". Selecting a row shows the message in its conversation in the central pane, highlighted and read-only; double-clicking the row, or Go to message, opens the real conversation. The default demo keeps an empty Saved list, because `e2e/saved-messages.ts` depends on it.

The showcase opens with **Emma Ward** and **Design Studio** pinned. Both appear in the desktop app bar, and each appears at the top of its sidebar list.

### Guided tour

Without `tutorial=false`, the default demo runs a guided tour. Its Saved messages tip (`saved-hint`, English and French) points at the Saved icon in the icon rail.

## Recording a Demo Video

A Playwright pipeline drives demo mode and records a promo-style walkthrough of the major features. It produces two variants from one shared storyboard:

| Command                   | Produces                              | Length                |
|---------------------------|---------------------------------------|-----------------------|
| `npm run demo:video`      | both variants                         | —                     |
| `npm run demo:video:reel` | `video/fluux-demo-reel.{mp4,webm}`    | ~2m 34s highlight reel |
| `npm run demo:video:full` | `video/fluux-demo-full.{mp4,webm}`    | Extended full tour    |

Output is written to the git-ignored `video/` directory at the repo root, as **native 1920×1080 MP4 and WebM** (no upscaling). Set `FLUUX_VIDEO_OUTPUT_DIR` to an absolute directory to keep captures and exports outside the checkout:

```bash
FLUUX_VIDEO_OUTPUT_DIR=/path/to/temporary-output npm run demo:video:reel
```

The introduction reads the version from the root `package.json`. The README
transcode command below assumes the default `video/` location; with a custom
output directory, use that directory's reel as the input instead.

### README clip

The project `README.md` links to a compact copy of the reel, using a current desktop screenshot as its preview. The clip lives at `assets/readme/fluux-demo.mp4` (tracked, unlike `video/`), so refreshing it does not leave a separately uploaded embed pointing at an older version. To refresh it after a storyboard change:

```bash
npm run demo:video:reel      # 1. (re)generate the native 1080p reel
npm run demo:video:readme    # 2. re-encode it to a compact clip
```

`demo:video:readme` runs ffmpeg on `video/fluux-demo-reel.mp4` (so generate the reel first) and writes a 1080p H.264 clip at CRF 30, small enough to commit, full resolution preserved. File size depends on the captured scenes.

The README also links separately to `assets/readme/fluux-ios-preview.mp4`.
The desktop reel commands do not update it. To refresh it, start from the
finished 1080p MP4 from [the iOS preview project](https://github.com/processone/demo-videos/tree/main/fluux-ios-video).
Set `IOS_EXPORT` to that file and convert it without re-rendering. This command
removes the AAC soundtrack and preserves the resolution and frame rate:

```bash
ffmpeg -i "$IOS_EXPORT" \
  -vf 'scale=out_range=tv:out_color_matrix=bt709,format=yuv420p,setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv' \
  -c:v libx264 -threads 4 -crf 30 -preset slow \
  -color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 \
  -movflags +faststart -an assets/readme/fluux-ios-preview.mp4
```

### Prerequisites

```bash
npm run build:sdk                 # demo consumes the built SDK
npx playwright install chromium   # one-time, if not already installed
# ffmpeg must be on PATH: it assembles the captured frames into the MP4 + WebM
```

Playwright starts the dev server automatically (reusing one already running on `:5173`).

### How it works

The recorder is a **deterministic stepped capture** (see `e2e/video/director.ts`):

- The app renders at a dense **1280×720** viewport with **`deviceScaleFactor: 1.5`**, so it fills the frame (like the marketing screenshots) and `page.screenshot()` produces **true native 1920×1080** frames, no upscaling. (`recordVideo` / CDP screencast capture at the CSS-viewport resolution, forcing a 720p-or-upscale trade-off; `page.screenshot()` respects the device scale.)
- It takes **one screenshot per output frame.** Script-controlled motion (the synthetic gliding cursor, caption and title-card fades) advances one eased step per frame, so motion is smooth by construction and fully deterministic (no virtual-clock fragility).
- The app's own CSS transitions/animations are **frozen**, so every frame is a clean, deterministic still; static moments are a single screenshot held for a duration.
- "Live" beats (typing indicators, incoming messages, reactions) are injected through `DemoClient` and then held, rather than relying on wall-clock timers.
- ffmpeg assembles the frames (with per-frame durations) into an exact, smooth **30fps** MP4 + WebM.

Because it screenshots frame-by-frame, **rendering is slower than real time** (the 0.18.0 reel took about four minutes on the capture Mac), fine for a one-off asset, and the result is reproducible.

### Editing the walkthrough

| File                             | Purpose                                                                    |
|----------------------------------|----------------------------------------------------------------------------|
| `e2e/video/storyboard.ts`        | Ordered scenes: add, reorder, or retag features here                       |
| `e2e/video/director.ts`          | The stepped recorder: frame capture, cursor/caption/beat actions, assembly |
| `e2e/video/helpers.ts`           | Constants, page bootstrap, overlay (cursor / caption / title) injection    |
| `e2e/video/record.ts`            | Entry point (the `reel` and `full` tests)                                  |
| `e2e/playwright.video.config.ts` | Dense fixture viewport, timeout, dev-server reuse                          |

Each scene is tagged `variant: 'reel'` (appears in both videos) or `variant: 'full'` (full tour only), so the reel is a strict subset of the full tour. Scenes drive the `Director`, e.g. `d.navigateTo('rooms')`, `d.selectItem('Team Chat')`, `d.caption(...)`, `d.typeBeat(...)`.

## Architecture

### Entry Point

`apps/fluux/demo.html` loads `apps/fluux/src/demo.tsx`, which:

1. Clears all persisted state (localStorage and IndexedDB) to prevent stale data
2. Builds demo data via `buildDemoData()` and `buildDemoAnimation()` from `apps/fluux/src/demo/demoData.ts`
3. Creates a `DemoClient` instance and calls `populateDemo(data)` with the built data
4. Renders the app with the demo client injected via `<XMPPProvider client={demoClient}>`
5. Starts live animations after React mounts via `startAnimation(steps)`

### DemoClient (SDK)

`packages/fluux-sdk/src/demo/DemoClient.ts` extends `XMPPClient`:

- Simulates server responses through `beginStanzaSend()` and `beginIQSend()` without a real XMPP connection. Echoed room posts get a demo archive ID. The echo applies retractions to their original posts; corrections and reactions are applied by the sender. These updates and body-less chat states do not add message rows.
- `populateDemo(data: DemoData)` seeds all Zustand stores synchronously via `emitSDK()` calls
- `startAnimation(steps: DemoAnimationStep[])` schedules timed events (typing, messages, reactions) on `setTimeout`s
- Sets MAM query state to "history complete" so no loading spinners appear
- Serves the XEP-0490 MDS PEP node from an in-memory registry, so `client.mds.publishDisplayed/fetchAllDisplayed/retractDisplayed` round-trip in demo mode

### Room stress scenarios

Open `/demo.html?tutorial=false&stress=rooms:1,messages:5000,occupants:97,activate:1,msgStep:0&perf=1`
to measure a large room. The default `mode:chronological` gives each successive message in
a room a timestamp one millisecond later. Later rooms have older histories. `msgStep:0`
delivers the backlog in one task without changing the timestamps.

- Add `,mode:backfill` to the stress parameter to reproduce the original equal-timestamp
  workload. Rotating senders force repeated sorting. Start small because 5,000 messages
  can exceed WebKit's memory limit.
- Use `,mode:live` for timestamps that advance across rooms and exercise sidebar reordering.

### Simulating cross-device read sync (XEP-0490 MDS)

Seeded and stress-generated messages carry a deterministic XEP-0359 stanza-id
(`sid-<messageId>`), and `DemoClient.simulateRemoteDisplayed(jid, stanzaId)`
plays the "another of my devices read up to this message" notify: it upserts
the marker on the simulated PEP node and emits `read:displayed-synced`.

Example, reproduce the unread divider position after catching up elsewhere:

```js
// 1. Seed a deep room backlog (1000 messages, stanza-ids sid-stress-0-0 … sid-stress-0-999)
await __demoClient.runStressScenario({ kind: 'room-join', rooms: 1, occupants: 5, messagesPerRoom: 1000, msgStepMs: 0 }).done

// 2. Watch marker decisions in the console
localStorage.setItem('fluux:scroll-debug', '1')

// 3. With the room closed, simulate the other device having read to message 850
__demoClient.simulateRemoteDisplayed('stress-0@conference.fluux.chat', 'sid-stress-0-850')

// 4. Open the room, the "new messages" divider should sit just after message 850
```

The SDK also exports the `DemoData`, `DemoAnimationStep`, and related type interfaces, plus time-offset helpers (`minutesAgo`, `hoursAgo`, `daysAgo`) so any app can build its own demo data.

### Demo Data (App)

`apps/fluux/src/demo/demoData.ts` contains all Fluux-specific demo content:

- Contacts, presence events, conversations, messages, rooms, occupants, room messages, activity events
- All message IDs are stable strings (e.g., `demo-emma-1`) to prevent duplicates across reloads
- Timestamps are relative to `Date.now()` so the demo always looks fresh
- Exports `buildDemoData(): DemoData` and `buildDemoAnimation(): DemoAnimationStep[]`

### Demo Assets

`apps/fluux/public/demo/` contains:

| File                            | Description                                       |
|---------------------------------|---------------------------------------------------|
| `avatar-emma.webp`              | Contact avatar (256x256 WebP)                     |
| `avatar-james.webp`             | Contact avatar                                    |
| `avatar-sophia.webp`            | Contact avatar                                    |
| `avatar-olivia.webp`            | Contact avatar                                    |
| `avatar-mia.webp`               | Contact avatar                                    |
| `avatar-self.webp`              | Own user avatar                                   |
| `screenshot-contacts.png`       | Contacts view screenshot (Emma's conversation)    |
| `screenshot-chat-dark.png`      | Chat dark mode screenshot (Olivia's conversation) |
| `screenshot-chat-light.png`     | Chat light mode screenshot (Olivia's conversation)|
| `screenshot-code-block.png`     | Code block screenshot (James's conversation)      |
| `screenshot-poll.png`           | Poll feature screenshot (Team Chat)               |
| `fluux-sdk-api-reference.pdf`   | PDF attachment in Sophia's conversation           |
| `sdk-walkthrough.mp4`           | Video attachment in Sophia's conversation         |
| `link-preview-fluux-013.png`    | OG image for link preview in James's conversation |

## Production Build Isolation

Demo assets are **never included** in production builds:

1. **Vite build input**: `demo.html` is not listed in `rollupOptions.input`
2. **Strip plugin**: the `strip-demo` Vite plugin deletes `dist/demo/` and `dist/demo.html` after build
3. **Service worker**: `globIgnores: ['demo/**', 'demo.html']` excludes demo files from SW precache

## Adding or Modifying Demo Content

- Edit `apps/fluux/src/demo/demoData.ts` to change conversations, messages, or contacts
- Add new assets to `apps/fluux/public/demo/`
- The `DemoClient` is exported from `@fluux/sdk` so third-party apps can build their own demo data using the `DemoData` interface and time helpers
