# Aurora theme contrast checks

The [theme contrast tests](../apps/fluux/src/themes/themeContrast.test.ts)
cover two recurring problems from the June 2026 review.

- **Pattern A, surface boundaries.** Open a floating control over a panel.
  Its edge should remain visible against the actual surface in both themes.
  Compare the composited border with its backdrop when the border uses alpha.
- **Pattern B, text contrast.** Check body text, muted labels and timestamps
  against their rendered backgrounds. Normal text needs a contrast ratio of
  at least 4.5 to 1.

Use [theme tokens](THEMES.md) for sender colors, statuses and focus indicators.
Check the result in both modes with a keyboard and a narrow viewport.
