// SPDX-License-Identifier: GPL-3.0-only
// This file is part of the NoteGen web fork. See LICENSE and FORK.md.
//
// Static pins for DA-12-12 (G-F2-6 W5): the web viewport must allow
// user zoom (WCAG 1.4.4, desain F11) and the mobile shell must not
// block pinch-zoom in JS. Browser zoom is the compensation instead
// of a mobile UI scale slider (the desktop slider stays the desktop
// compensation). Unwanted focus zoom on iOS stays prevented by the
// 16px input rule, not by blocking zoom. Runtime proof (pinch on a
// real phone) belongs to the browser rerun.
//
// Run: `pnpm vitest run --project unit src/app/viewport.spec.ts`

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

describe("viewport zoom allowed (DA-12-12)", () => {
  const HERE = dirname(fileURLToPath(import.meta.url));
  const LAYOUT = readFileSync(join(HERE, "layout.tsx"), "utf8");
  const MOBILE_VIEWPORT = readFileSync(join(HERE, "..", "components", "mobile-viewport.tsx"), "utf8");
  const MOBILE_STYLES = readFileSync(join(HERE, "mobile", "mobile-styles.css"), "utf8");

  it("root layout viewport does not forbid user scaling", () => {
    expect(LAYOUT).toContain('name="viewport"');
    expect(LAYOUT).toContain("viewport-fit=cover");
    expect(LAYOUT).not.toContain("maximum-scale");
    expect(LAYOUT).not.toContain("minimum-scale");
    expect(LAYOUT).not.toContain("user-scalable=no");
  });

  it("mobile shell does not block pinch-zoom in JS", () => {
    expect(MOBILE_VIEWPORT).not.toContain("preventInterfacePinchZoom");
    expect(MOBILE_VIEWPORT).not.toContain("addEventListener('touchmove'");
  });

  it("the 16px input rule stays as the iOS focus-zoom guard", () => {
    expect(MOBILE_STYLES).toContain("font-size: 16px");
  });
});
