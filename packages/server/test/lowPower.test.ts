/**
 * Plugin-side rules behind the low-power / churn fixes. The plugin package has
 * no test runner; these modules import nothing from Obsidian, so they run here
 * (same approach as pairing.test.ts).
 *
 * - ExclusionFilter: custom patterns must win over the config-category toggles.
 *   They used to be checked last, so `.obsidian/plugins/<x>/**` never excluded
 *   anything while "Installed community plugins" was on.
 * - pacing: the repeat-upload gap for large files.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ExclusionFilter } from "../../plugin/src/ExclusionFilter.js";
import type { PluginSettings } from "../../plugin/src/main.js";
import {
  repeatUploadGapMs, repeatUploadWaitMs, fmtBytes,
  CHURN_GAP_MS, CHURN_GAP_LARGE_MS, LOW_POWER_CHURN_FACTOR,
} from "../../plugin/src/pacing.js";

const MB = 1024 * 1024;

function settings(over: Partial<PluginSettings> = {}): PluginSettings {
  return {
    syncHiddenFiles: true, syncTrash: false,
    syncImages: true, syncAudio: true, syncVideos: true, syncPDFs: true, syncOtherTypes: false,
    syncThemesAndSnippets: true, syncMainSettings: true, syncAppearanceSettings: true, syncHotkeys: true,
    syncActiveCorePlugins: true, syncCorePluginSettings: true, syncActiveCommunityPlugins: true,
    syncInstalledCommunityPlugins: true, keepConfigLocal: false, exclusionList: "",
    ...over,
  } as PluginSettings;
}

test("exclusion: a custom pattern excludes a plugin cache even with plugin sync on", () => {
  const f = new ExclusionFilter(settings({ exclusionList: ".obsidian/plugins/similarity/**" }), ".obsidian");
  assert.equal(f.isExcluded(".obsidian/plugins/similarity/embeddings-xenova-x.bin"), true);
  assert.equal(f.isExcluded(".obsidian/plugins/similarity/index-xenova-x.json"), true);
  // Other plugins, and the rest of the config, still sync.
  assert.equal(f.isExcluded(".obsidian/plugins/dataview/main.js"), false);
  assert.equal(f.isExcluded(".obsidian/plugins/dataview/data.json"), false);
  assert.equal(f.isExcluded(".obsidian/app.json"), false);
  assert.equal(f.isExcluded("Notes/Today.md"), false);
});

test("exclusion: patterns also beat the core-settings and hotkey toggles", () => {
  const f = new ExclusionFilter(settings({ exclusionList: "# local only\n.obsidian/hotkeys.json\n.obsidian/graph-*.json" }), ".obsidian");
  assert.equal(f.isExcluded(".obsidian/hotkeys.json"), true);
  assert.equal(f.isExcluded(".obsidian/graph-colors.json"), true);
  assert.equal(f.isExcluded(".obsidian/daily-notes.json"), false);
});

test("exclusion: immutable rules still hold with no patterns", () => {
  const f = new ExclusionFilter(settings(), ".obsidian");
  assert.equal(f.isExcluded(".obsidian/workspace.json"), true);
  assert.equal(f.isExcluded(".obsidian/plugins/ion-sync/data.json"), true);
  assert.equal(f.isExcluded("repo/.git/HEAD"), true);
  assert.equal(f.isExcluded(".obsidian/plugins/similarity/index.json"), false);
});

test("attachment classification", () => {
  for (const p of ["a/b.png", "x.JPG", "talk.mp3", "clip.mp4", "doc.pdf"]) assert.equal(ExclusionFilter.isAttachment(p), true, p);
  for (const p of ["note.md", "data.json", "main.js", "index.bin", "noext"]) assert.equal(ExclusionFilter.isAttachment(p), false, p);
});

test("pacing: small files are never held back", () => {
  assert.equal(repeatUploadGapMs(0, false), 0);
  assert.equal(repeatUploadGapMs(MB - 1, true), 0);
  assert.equal(repeatUploadWaitMs({ t: 1_000, size: 200 * 1024 }, 1_001, false), 0);
  assert.equal(repeatUploadWaitMs(undefined, 1_000, true), 0);
});

test("pacing: large files wait out the gap; low-power lengthens it", () => {
  assert.equal(repeatUploadGapMs(5 * MB, false), CHURN_GAP_MS);
  assert.equal(repeatUploadGapMs(23 * MB, false), CHURN_GAP_LARGE_MS);
  assert.equal(repeatUploadGapMs(23 * MB, true), CHURN_GAP_LARGE_MS * LOW_POWER_CHURN_FACTOR);
  const last = { t: 100_000, size: 23 * MB };
  assert.equal(repeatUploadWaitMs(last, 104_000, false), CHURN_GAP_LARGE_MS - 4_000);
  assert.equal(repeatUploadWaitMs(last, 100_000 + CHURN_GAP_LARGE_MS, false), 0);
  assert.equal(repeatUploadWaitMs(last, 100_000 + CHURN_GAP_LARGE_MS + 1, false), 0);
});

test("pacing: an embeddings cache rewritten every 4 s uploads at most once per gap", () => {
  // Simulate a 23 MB file changing every 4 s for 10 minutes. An upload happens
  // whenever the wait is 0 (or when a held upload's timer fires at the gap).
  let last: { t: number; size: number } | undefined;
  let uploads = 0;
  let pendingAt: number | null = null;
  for (let now = 0; now <= 600_000; now += 1_000) {
    if (pendingAt !== null && now >= pendingAt) { uploads++; last = { t: now, size: 23 * MB }; pendingAt = null; }
    if (now % 4_000 === 0) {
      const wait = repeatUploadWaitMs(last, now, false);
      if (wait === 0 && pendingAt === null) { uploads++; last = { t: now, size: 23 * MB }; }
      else if (pendingAt === null) pendingAt = now + wait;
    }
  }
  // Was 150 uploads (one per write); now one per 2-minute gap: 6 in 10 min.
  assert.ok(uploads <= 6, `expected <= 6 uploads, got ${uploads}`);
  assert.ok(uploads >= 5, `expected the cache to keep syncing, got ${uploads}`);
});

test("fmtBytes", () => {
  assert.equal(fmtBytes(80), "80 B");
  assert.equal(fmtBytes(412 * 1024), "412 KB");
  assert.equal(fmtBytes(23_066_164), "22.0 MB");
});
