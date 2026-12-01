/**
 * SyncCleanup — runs on an interval and:
 *  1. Trims old content versions per file down to config.versionsPerFile
 *  2. Permanently purges deleted-file records once they're old enough AND
 *     all known devices have come online since the deletion (so they've had a
 *     chance to sync the delete).
 */
import type { SyncContext } from "../context.js";

/** How long a landed upload is remembered (plugin replays expire after 7 days). */
export const LANDED_LEDGER_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Trim one path's version history down to `keep` versions. Returns how many
 * version rows were removed. Used by the periodic cleanup for every path, and
 * right after an upload for hidden/config paths (see fileData), which a plugin
 * can rewrite every few seconds — e.g. a 23 MB embeddings cache stored ~100
 * versions (2+ GB) in half an hour before the hourly cleanup ran.
 *
 * Trims by ARRIVAL order (row id), never the head's row, and deletes a version
 * file only once no remaining row references its mtime. Trimming by device
 * mtime could delete the real head when a device clock ran ahead and left a
 * stale version with a larger mtime.
 */
export function trimVersions(ctx: SyncContext, filePath: string, keep: number): number {
  const { db, storage } = ctx;
  const toTrim = db.getVersionRowsToTrim(filePath, keep);
  if (toTrim.length === 0) return 0;
  for (const row of toTrim) db.deleteVersionRowById(row.id);
  const inUse = db.getVersionMtimesInUse(filePath);
  try {
    for (const m of new Set(toTrim.map((r) => r.mtime))) {
      if (!inUse.has(m)) storage.deleteVersion(filePath, m);
    }
  } catch (e) {
    pushLog(ctx, `[cleanup] skipped version trim for ${JSON.stringify(filePath)}: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
  return toTrim.length;
}

export class SyncCleanup {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private ctx: SyncContext) {}

  start(): void {
    const intervalMs = this.ctx.config.cleanup.intervalSecs * 1_000;
    setTimeout(() => this.run(), 30_000);
    this.timer = setInterval(() => this.run(), intervalMs);
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  run(): void {
    const { config, db, storage } = this.ctx;
    const { versionsPerFile } = config.cleanup;

    // 1. Trim version history
    const allPaths = db.getAllFilePaths();
    let trimmedCount = 0;
    for (const filePath of allPaths) {
      trimmedCount += trimVersions(this.ctx, filePath, versionsPerFile);
    }

    // 2. Hard-delete tombstones every device has already synced past.
    //
    // A deletion is stamped with the seq at which it happened. Once EVERY known
    // device's durable cursor (synced_seq) has passed that seq, they have all
    // seen the deletion (or bootstrapped fresh without the file), so the record
    // can be permanently removed — the server "forgets it ever existed". This
    // replaces the old fixed 7-day wait: it's immediate once devices are caught
    // up, and safe because a delete a device hasn't seen yet has seq greater than
    // that device's synced_seq and is therefore skipped. A stale device that
    // never returns will hold minSynced down and block purging — remove it from
    // the dashboard Devices list to let cleanup proceed.
    const minSynced = db.getMinSyncedSeq();
    const purgeable = db.getDeletedFilesUpToSeq(minSynced);
    for (const file of purgeable) {
      // A malformed legacy path (e.g. ".") makes Storage refuse the delete;
      // still drop the DB row so one bad record can't stall every later purge.
      try {
        storage.deleteAllVersions(file.path);
      } catch (e) {
        pushLog(this.ctx, `[cleanup] skipped storage purge for ${JSON.stringify(file.path)}: ${e instanceof Error ? e.message : String(e)}`);
      }
      db.deleteFileMeta(file.path);
    }

    // 3. Age out the landed-upload ledger. Kept well past the plugin's 7-day
    //    expiry for unconfirmed uploads, so any replay it can still send finds
    //    its record here.
    db.pruneLanded(Date.now() - LANDED_LEDGER_TTL_MS);

    if (purgeable.length > 0 || trimmedCount > 0) {
      pushLog(
        this.ctx,
        `[cleanup] trimmed ${trimmedCount} old versions; purged ${purgeable.length} deleted file record(s) (all devices synced past seq ${minSynced === Number.MAX_SAFE_INTEGER ? "∞ (no devices)" : minSynced})`
      );
    }
  }
}

function pushLog(ctx: SyncContext, msg: string): void {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  ctx.logBuffer.push(line);
  if (ctx.logBuffer.length > 200) ctx.logBuffer.shift();
}
