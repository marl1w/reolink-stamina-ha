/**
 * Tests for when the panel introduces itself, run under node.
 *
 * A dialog that opens when it should not is the most annoying thing a panel can do, and the
 * rule that governs it is four lines with three states that are easy to confuse: never seen
 * anything, seen an older release, seen this one. Getting it wrong means either nagging
 * every visit or never appearing at all, and neither shows up in a screenshot.
 *
 * Run via scripts/check.sh.
 */

import assert from "node:assert/strict";

import {
  FEATURES,
  shouldIntroduce,
  summarise,
} from "../../custom_components/reolink_stamina/frontend/whats-new.js";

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

test("a fresh install is left alone", () => {
  // Somebody who just chose to install this read something about it five minutes ago.
  assert.equal(shouldIntroduce(null, "1.3.0", false), false);
});

test("an upgrade from before this existed is introduced", () => {
  assert.equal(shouldIntroduce(null, "1.3.0", true), true);
});

test("an upgrade from an earlier release is introduced", () => {
  assert.equal(shouldIntroduce("1.2.12", "1.3.0", true), true);
});

test("having seen this release, it stays gone", () => {
  assert.equal(shouldIntroduce("1.3.0", "1.3.0", true), false);
});

test("a downgrade counts as a change rather than being ignored", () => {
  // Deliberately not a version comparison: "different from what you were last shown" is the
  // question, and it needs no opinion about which way round two version strings go.
  assert.equal(shouldIntroduce("1.3.0", "1.2.12", true), true);
});

test("an unknown version says nothing at all", () => {
  // Better silent than opening on every single load because there is nothing to remember.
  assert.equal(shouldIntroduce("1.3.0", undefined, true), false);
  assert.equal(shouldIntroduce(null, "", true), false);
});

test("every feature says what it is and where to find it", () => {
  assert.ok(FEATURES.length >= 3, "the panel has more than one feature to introduce");
  for (const feature of FEATURES) {
    assert.ok(feature.title, "a feature with no title");
    assert.ok(feature.text.length > 40, `${feature.title}: too terse to be useful`);
    assert.ok(feature.where, `${feature.title}: nothing says where to find it`);
    assert.ok(feature.icon.startsWith("mdi:"), `${feature.title}: no icon`);
  }
});

test("the copy's markup is only what the dialog renders", () => {
  // Both fields are put on the page as HTML, and the copy bolds provider and device names.
  // It was not always so: `text` went in as textContent while `where` went in as markup, so
  // the cloud-sync line read "your <b>Synology</b>, <b>WebDAV</b> or <b>SFTP</b> NAS" with
  // the tags in front of the reader. Bold is the whole vocabulary, and the styling covers
  // exactly that — anything else is either invisible or a hole this list should not have.
  const allowed = /<\/?b>/g;
  for (const feature of FEATURES) {
    for (const [field, copy] of [
      ["text", feature.text],
      ["where", feature.where],
    ]) {
      const left = copy.replace(allowed, "");
      assert.ok(
        !/[<>]/.test(left),
        `${feature.title}: ${field} carries markup the dialog does not style: ${left}`
      );
      const opens = (copy.match(/<b>/g) || []).length;
      const closes = (copy.match(/<\/b>/g) || []).length;
      assert.equal(opens, closes, `${feature.title}: ${field} has an unclosed <b>`);
    }
  }
});

test("nothing is marked beta once it has graduated", () => {
  // The mark means "newer, and it has met less hardware". Everything in the list has now met
  // enough of it, and a tag left on a feature that graduated is a warning nobody can act on.
  const betas = FEATURES.filter((feature) => feature.beta).map((feature) => feature.title);
  assert.deepEqual(betas, [], `still marked beta: ${betas.join(", ")}`);
  assert.ok(!summarise().includes("beta"), "the summary still talks about betas");
});

test("the summary counts the list rather than claiming a number", () => {
  // It said "three of these are here already" over a list of two, because the list gained an
  // entry and the sentence did not. Counted now, and checked here so it cannot drift again.
  const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight"];
  const line = summarise();

  assert.ok(line.includes(words[FEATURES.length] || String(FEATURES.length)));
});

test("the guide explains optional AI search without promising it is already on", () => {
  const search = FEATURES.find((feature) => feature.title.includes("AI"));
  assert.match(search.text, /snapshots/i);
  assert.match(search.where, /Search footage/);
  assert.match(search.where, /after setup/);
  assert.doesNotMatch(summarise(), /nothing to switch on|all of these are on/i);
});

test("the summary copes with a list that is all one thing", () => {
  const stable = [{ beta: false }, { beta: false }];
  assert.ok(!summarise(stable).includes("beta"), "nothing in beta, so say nothing about it");
  assert.ok(summarise([{ beta: true }]).includes("the one marked beta is newer"));
});

process.stdout.write(`\n  ${ran - failures}/${ran} what's-new checks passed\n`);
process.exit(failures > 0 ? 1 : 0);
