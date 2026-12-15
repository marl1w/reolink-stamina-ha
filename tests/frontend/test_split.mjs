/**
 * Tests for how the panel divides itself between the list and the player, run under node.
 *
 * The two things worth pinning down are the ones a browser would only show you by being the
 * wrong shape: that a panel too narrow or too tall for a split does not get one, and that no
 * drag of the divider can take the rows below the width a row needs. The numbers are the
 * whole of the behaviour, so they are checked here rather than by eye at some window size.
 *
 * Run via scripts/check.sh.
 */

import assert from "node:assert/strict";

import {
  GUTTER,
  LIST_MIN,
  PLAYER_MIN,
  SPLIT_MIN_WIDTH,
  clampPlayerWidth,
  dockWidth,
  isPhone,
  openingPlayerWidth,
  splitFits,
  sharedWidth,
  timelinePlacement,
  TIMELINE_WIDTH,
  TIMELINE_MAX,
} from "../../custom_components/reolink_stamina/frontend/split.js";

let failures = 0;
let ran = 0;

function test(name, fn) {
  ran += 1;
  try {
    fn();
    process.stdout.write(`  ok ${name}\n`);
  } catch (error) {
    failures += 1;
    process.stdout.write(`  FAILED ${name}\n    ${error.message}\n`);
  }
}

/** The space the panes share at a given panel width, as the panel computes it. */
const shared = (panelWidth) => panelWidth - GUTTER;

test("a wide desktop panel is split", () => {
  assert.equal(splitFits(1600, 900), true);
});

test("the timeline docks whenever it, the list and the player all fit", () => {
  const least = TIMELINE_WIDTH + LIST_MIN + GUTTER + PLAYER_MIN;
  assert.equal(timelinePlacement(true, least, 700), "docked");
  assert.equal(timelinePlacement(true, least - 1, 700), "floating");
});

test("it floats on a phone and on a portrait window, and is nowhere when closed", () => {
  assert.equal(timelinePlacement(true, 390, 844), "floating");
  assert.equal(timelinePlacement(true, 1200, 1600), "floating");
  assert.equal(timelinePlacement(false, 1600, 900), null);
});

test("the docked timeline stays a narrow column", () => {
  assert.equal(TIMELINE_WIDTH, 160);
  assert.equal(dockWidth(null, 1400), 160);
  assert.equal(dockWidth(500, 1400), TIMELINE_MAX);
  assert.equal(dockWidth(302, 1400), 302);
  assert.equal(dockWidth(320, 940), 940 - GUTTER - LIST_MIN - PLAYER_MIN);
  assert.equal(sharedWidth(1400, 800, true, 272), 1400 - GUTTER - 272);
  assert.equal(sharedWidth(1400, 800, false, 272), 1400 - GUTTER);
});

test("only a docked timeline takes width from the list and player", () => {
  assert.equal(sharedWidth(1600, 900, true), 1600 - GUTTER - TIMELINE_WIDTH);
  assert.equal(sharedWidth(1600, 900, false), 1600 - GUTTER);
  assert.equal(sharedWidth(905, 700, true), 905 - GUTTER);
  const total = sharedWidth(1100, 700, true);
  assert.equal(total - clampPlayerWidth(5000, total), LIST_MIN);
});

test("a phone is not", () => {
  assert.equal(splitFits(390, 844), false);
});

test("neither is a small desktop window", () => {
  assert.equal(splitFits(820, 700), false);
});

test("nor a portrait window, however wide", () => {
  // A rotated monitor: room for both by width alone, but the shape where neither would be
  // usable side by side.
  assert.equal(splitFits(1200, 1600), false);
});

test("a landscape phone is short, not narrow, and stays whole", () => {
  assert.equal(splitFits(844, 390), false);
});

test("the split threshold leaves both minimums room", () => {
  assert.ok(
    LIST_MIN + PLAYER_MIN <= shared(SPLIT_MIN_WIDTH),
    `a split at ${SPLIT_MIN_WIDTH} cannot hold ${LIST_MIN} + ${PLAYER_MIN} + ${GUTTER}`
  );
});

test("dragging the divider all the way over still leaves the rows a list", () => {
  const total = shared(1440);
  const width = clampPlayerWidth(99_999, total);
  assert.equal(total - width, LIST_MIN);
});

test("and dragging it the other way leaves a player, not a strip", () => {
  assert.equal(clampPlayerWidth(0, shared(1440)), PLAYER_MIN);
});

test("a width that fits is honoured as asked", () => {
  assert.equal(clampPlayerWidth(700, shared(1600)), 700);
});

test("a remembered width survives a window that has no room for it", () => {
  // The panel keeps the asked-for width and re-clamps at every size, so a session in a
  // narrow window must not be able to shrink the number it goes back to.
  const asked = 900;
  const narrow = clampPlayerWidth(asked, shared(1000));
  assert.ok(narrow < asked, "the narrow window should have squeezed it");
  assert.equal(clampPlayerWidth(asked, shared(1800)), asked);
});

test("the smallest split gives both panes their minimum and no more", () => {
  const total = shared(SPLIT_MIN_WIDTH);
  const width = clampPlayerWidth(99_999, total);
  assert.ok(width >= PLAYER_MIN);
  assert.ok(total - width >= LIST_MIN);
});

test("the opening width is a share of the panel", () => {
  const total = shared(1440);
  const width = openingPlayerWidth(total);
  assert.ok(width > PLAYER_MIN, "and not the floor");
  assert.ok(total - width > LIST_MIN, "and not the ceiling");
});

test("the opening width never runs away with a very wide screen", () => {
  // Half of a 5K panel would be a video the height of the window and nothing to browse.
  assert.ok(openingPlayerWidth(shared(5120)) <= 800);
});

test("the opening width fits the smallest split there is", () => {
  const total = shared(SPLIT_MIN_WIDTH);
  const width = openingPlayerWidth(total);
  assert.ok(width >= PLAYER_MIN, `${width} is below the player's own floor`);
  assert.ok(total - width >= LIST_MIN, `${total - width} leaves the rows too little`);
});

test("a phone is a phone either way up, and a tablet or desktop is not", () => {
  assert.equal(isPhone(390, 844), true);
  assert.equal(isPhone(844, 390), true);
  assert.equal(isPhone(375, 667), true);
  assert.equal(isPhone(768, 1024), false, "a tablet held upright keeps its layout");
  assert.equal(isPhone(1024, 768), false, "a tablet held sideways splits");
  assert.equal(isPhone(1600, 900), false);
  assert.equal(isPhone(0, 0), false, "nothing measured yet is not a phone");
});

process.stdout.write(`\n  ${ran - failures}/${ran} split checks passed\n`);
process.exit(failures > 0 ? 1 : 0);
