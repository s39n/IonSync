import type { FileEntry, ServerMsg, FileHistoryResponseMsg, FileDataResponseMsg, ConflictListResponseMsg, ConflictContentResponseMsg, ConflictActionResponseMsg, FileDataUploadMsg, BackgroundSyncReq } from "@ionsync/protocol";
import { collectFolderChildren, cascadeDeleteExceedsSafetyCap, computeOfflineDeletes, verifyPluginBundle, verifyPluginFiles, UPDATE_FILE_NAMES, BG_BEACON_MAX_BYTES, BG_BEACON_MAX_FILES, BG_RESEND_CAP, APP_PING_CAP } from "@ionsync/protocol";
import { Platform, TFile, type TAbstractFile } from "obsidian";
import { WsManager, HIDE_GRACE_MS, type UpdateInfo } from "./WsManager.js";
import { Storage } from "./Storage.js";
import { XNotify, NotifyType, STATUS_WARN, STATUS_OK, STATUS_ERROR, STATUS_SYNC } from "./XNotify.js";
import { XTimeouts } from "./XTimeouts.js";
import { ExclusionFilter } from "./ExclusionFilter.js";
import { repeatUploadWaitMs, fmtBytes } from "./pacing.js";
import Utils from "./Utils.js";
import { PLUGIN_UPDATE_PUBKEY } from "./updateKey.js";
import { appInternals, vaultOnRaw, vaultOnFileEvent } from "./obsidian-internals.js";
import type { IonSyncPlugin } from "./main.js";
import { diff_match_patch } from "diff-match-patch";
import { deriveKey, encryptToBytes, decryptFromBytes, isEncryptedBytes, getWriteVersion } from "./Crypto.js";

interface DeleteQueueEntry {
  metadata: Partial<FileEntry>;
  timestamp: number;
}

type VaultAction = "create" | "modify" | "delete" | "rename";

/** Vault-scoped localStorage key holding uploads whose delivery is unconfirmed
 *  (sent as the app backgrounded, or dropped by a closing socket). Re-sent on
 *  the next connect; see _replayBackgroundConfirm. */
const BG_CONFIRM_KEY = "ionsync-bg-confirm";
/** Bound on the confirm list (newest kept). */
const BG_CONFIRM_MAX = 1000;
/** Most entries replayed per connect (the rest wait for the next one). */
const BG_REPLAY_BATCH = 200;
/** Entries older than this are dropped rather than replayed. */
const BG_CONFIRM_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** An upload sent this recently may still have been in the socket buffer when
 *  the OS froze the app; treat it as unconfirmed too. */
const BG_RECENT_MS = 10_000;

/** Upload backpressure: don't start reading/encoding the next file until the
 *  socket has sent all but this many bytes of the previous one. */
const UPLOAD_LOW_WATER = 512 * 1024;
/** Give up waiting for the socket to drain after this long and send anyway. */
const UPLOAD_DRAIN_TIMEOUT_MS = 120_000;
/** "This file keeps changing" notice: this many uploads in a row of one ≥5 MB
 *  file that each had changed again inside the repeat-upload gap (see
 *  pacing.ts) — almost always a plugin cache or index that should be excluded. */
const CHURN_NOTICE_STREAK = 3;
const CHURN_NOTICE_MIN_BYTES = 5 * 1024 * 1024;
/** Config-folder safety poll interval (the "raw" event is the primary detector). */
const CONFIG_POLL_MS = 30_000;
const CONFIG_POLL_LOW_POWER_MS = 5 * 60_000;

/**
 * One unconfirmed upload. `sent` is the key distinction:
 *   - true  → the bytes were handed to an open socket and MAY have landed; the
 *             replay is a `resend` (the server drops it if already known), built
 *             on the recorded true base, and only if the file still holds sha1.
 *   - false → the socket was already closed; the bytes never left. The replay is
 *             an ordinary upload (metadata was never advanced, so its base is right).
 *   - unset → a debounced edit recorded before the flush ran.
 * For false/unset entries, `sha1`/`baseSha1`/`originBaseSha1` (if present)
 * describe the path's earlier possibly-lost send that the entry replaced; the
 * replay uses them to re-deliver it or to base the newer edit correctly. With
 * no such send and no content change, there is nothing to replay.
 * `originBaseSha1` is the base the burst of sends began from (see WsManager);
 * the server falls back to it when `baseSha1` itself never arrived.
 */
interface ConfirmEntry { path: string; t: number; sha1?: string; baseSha1?: string; originBaseSha1?: string; sent?: boolean }

/** Outcome of _sendFileEvent. The last three mean "handled, will go later":
 *  coalesced (an upload of this path is already running and will re-run with
 *  the latest content), deferred (waiting out the repeat-upload gap or a metered
 *  connection), toolarge (above this device's max file size; never sent). */
type SendResult = "sent" | "unsent" | "unchanged" | "unreadable" | "superseded" | "missing" | "offline"
  | "coalesced" | "deferred" | "toolarge";

/** What caused an upload — shown in the activity log and debug console. */
type UploadTrigger = "edit" | "config-change" | "config-poll" | "reconcile" | "server-request"
  | "replay" | "manual" | "throttled" | "unmetered";

/** Options for _sendFileEvent. Everything but `trigger` is used by the
 *  background replay; see _sendFileEventNow. */
interface SendOpts {
  resend?: boolean | "auto";
  baseSha1?: string;
  originBaseSha1?: string;
  expectSha1?: string;
  lastSent?: { sha1: string; baseSha1?: string; originBaseSha1?: string };
  trigger?: UploadTrigger;
}

export class XSync {
  isSyncing = false;
  ws: WsManager;
  storage: Storage;
  xNotify: XNotify;

  private xTimeouts = new XTimeouts();
  private exclusionFilter: ExclusionFilter | null = null;
  private eventRefs: Record<string, unknown> = {};
  /** >0 during a background flush: send full file content, never a delta
   *  patch, so each captured upload is self-contained and can be beaconed
   *  (the server stitches patches only on the WS path). A counter, not a flag,
   *  so overlapping flushes (hide→show→hide) can't switch it off early. */
  private _forceFullDepth = 0;
  /** Mobile: pending "disconnect after the hide grace period" timer. */
  private _hideDisconnectTimer: number | null = null;
  /** The background-confirm replay currently running, if any. */
  private _replayInFlight: Promise<void> | null = null;

  private deleteQueue: Record<string, DeleteQueueEntry> = {};
  private isProcessingDeleteQueue = false;

  private unsentSessionEvents: Record<string, { action: VaultAction; file: TAbstractFile }> = {};
  private activityLog: string[] = [];
  private readonly MAX_ACTIVITY = 200;

  // ── Upload pacing (see _sendFileEvent) ──
  /** Paths with an upload being read/encoded/sent right now. */
  private _uploadInFlight = new Set<string>();
  /** Serialises reconcile / server-requested uploads (see _uploadFile). */
  private _uploadChain: Promise<void> = Promise.resolve();
  /** Paths that changed again while their upload was in flight: re-run once
   *  (value: whether any of those requests was forced). */
  private _uploadAgain = new Map<string, boolean>();
  /** path → when it was last uploaded, and how big it was. */
  private _lastUpload = new Map<string, { t: number; size: number }>();
  /** path → timer for an upload held back by the repeat-upload gap. */
  private _throttleTimers = new Map<string, number>();
  /** path → consecutive uploads that had changed again inside the gap. */
  private _churnStreak = new Map<string, number>();
  /** Paths already warned about (once per session). */
  private _churnWarned = new Set<string>();
  /** Paths already logged as over the size limit (once per session). */
  private _tooLargeLogged = new Set<string>();
  /** Attachment uploads held while the connection is metered. */
  private _meteredUploads = new Set<string>();
  private _connectionListener: (() => void) | null = null;
  private _drainingDeferred = false;

  private syncUpCount = 0;
  private syncDownCount = 0;
  private syncApplyCount = 0;

  private configCheckInterval: number | null = null;
  private _syncWatchdog: number | null = null;
  /** Wall-clock of the last sync progress (a batch applied or sync_done). The
   *  watchdog uses it to detect a stalled bootstrap that stopped advancing. */
  private _lastSyncProgress = 0;
  private wakeLock: WakeLockSentinel | null = null;

  private inited = false;
  private isEnabled = false;

  // Cursor sync (phase 2): highest server seq we have applied. Persisted in
  // plugin settings; sent as `since` in sync_cursor. The upload direction is
  // reconciled locally after sync_done (see _reconcileUploads).
  private _lastSyncedSeq = 0;
  // True between sending sync_cursor and receiving sync_done. While set, only
  // ordered session pushes advance the checkpoint; live pushes are deferred.
  private _inCursorSession = false;
  // Highest seq from live (non-session) pushes during a session, folded into the
  // cursor at sync_done once the ordered stream is fully applied.
  private _liveMaxSeq = 0;
  // Throttle timer for persisting the cursor mid-stream (resumable bootstrap).
  private _cursorCheckpointTimer: number | null = null;
  // Highest seq applied per path. Lets a live push that jumped ahead of a sync
  // backlog avoid being clobbered by an older bootstrap push for the same file.
  private _appliedSeq = new Map<string, number>();
  // The full-vault reconcile scan only catches edits made while the app was
  // CLOSED; in-session edits are captured by vault events. So it only needs to
  // run on the first sync after load — reconnect syncs skip the O(vault) scan.
  // Reset to true in load().
  private _needsFullReconcile = true;

  private responseListeners: Array<(msg: ServerMsg) => boolean> = [];
  private messageQueue: ServerMsg[] = [];
  private isProcessingQueue = false;

  // Completeness audit (integrity safety net). After a bootstrap the client asks
  // the server for the sha1 of every active file and diffs it against the local
  // vault; anything missing on disk (or at a different sha1) is pulled back with
  // a targeted verify_missing. This catches the silent under-fetch a "caught up"
  // cursor can hide (2026-08). `_verifyManifest` accumulates the streamed chunks;
  // `_verifying` guards against overlapping passes.
  private _verifyManifest: Map<string, string> | null = null;
  private _verifying = false;
  // Immutable snapshot of local paths captured when the audit STARTS, so a
  // concurrent computeTree/sync clearing the shared tree can't make the diff
  // see an empty vault (which would flag everything "missing" — the 2026-08
  // false alarm). Diff against this, never the live tree.
  private _verifyLocalPaths: Set<string> | null = null;
  // Auto-audit is DISABLED for now. It fired false "N missing" counts while the
  // local metadata index was empty/rebuilding (2026-08-10), which was alarming
  // even though the hard cap meant it never changed a file. Re-enable (set true)
  // only once metadata persistence is solid and the diff is validated against a
  // healthy vault — ideally behind a manual "Verify vault against server" command
  // first. The handler, snapshot, and cap all remain in place.
  private _verifyPendingThisLoad = false;
  // True while a manual "Verify against server" runs, so completion shows a
  // visible success notice instead of only a debug-log line.
  private _verifyManual = false;

  // ── E2EE circuit breaker + apply-failure tracking ─────────────────────────
  // Set on the FIRST decrypt failure / missing key. While set we stop applying
  // (undecryptable) content and pause sync instead of writing garbage and
  // flooding one warning per file. Cleared on the next fresh connect so a
  // corrected password retries automatically (see _onConnected).
  private _e2eeHalted = false;
  // Set by _applyServerFile when a push FAILED to apply (decrypt error, write
  // error) — as opposed to a legitimate skip (echo, exclusion, already-present).
  // The caller must NOT advance the cursor past a failed file, or it becomes a
  // silent under-fetch (device thinks it's caught up while missing files).
  private _lastApplyFailed = false;
  // Any ordered session push failed to apply during the current bootstrap batch,
  // so the batch must not finalize as "complete".
  private _sessionHadApplyFailure = false;
  // Hard ceiling on files a single audit may auto-repair. A legitimate
  // under-fetch is small; hundreds/thousands "missing" means the LOCAL index is
  // wrong (empty metadata, cleared tree, path mismatch), NOT that the server is
  // right — auto-pulling then would clobber good local files. Over this, refuse
  // to repair and surface it instead. This cap is what makes the audit safe.
  private static readonly VERIFY_REPAIR_CAP = 300;

  // Paths we are actively writing via _applyServerFile.  When the vault fires
  // a create/modify event for one of these paths we suppress it — otherwise the
  // plugin would re-upload the file it just received, which can race with edits
  // on other vaults and produce spurious "Conflicted Copy" files there.
  //
  // REFCOUNT, not a Set. While another device types, pushes for the SAME path
  // stream in every ~0.75s and applies overlap. A Set collapses two pending
  // writes into one entry: the first vault event consumes it and the second
  // escapes the guard as a "real" edit, re-uploading just-applied content with
  // a fresh mtime — the echo that fed the July 2026 conflict-copy storm. Each
  // write increments; each suppressed create/modify event decrements.
  private _applyingPaths = new Map<string, number>();

  // Per-path debounce timers for config-dir "raw" events (see _registerRawEvent).
  // window.setTimeout returns a number in Obsidian's browser environment.
  private _rawDebounce = new Map<string, number>();

  // Debounce timer for a scope-setting change → full re-scan (see scheduleFullReconcile).
  private _reconcileDebounce: number | null = null;

  // Signature of a plugin update already written to disk this session. Since the
  // plugin no longer hot-reloads itself, the server keeps reporting the same
  // update on every reconnect until the user restarts — this dedups the notice.
  private _downloadedUpdateSig: string | undefined;

  private _applyingAdd(path: string): void {
    this._applyingPaths.set(path, (this._applyingPaths.get(path) ?? 0) + 1);
  }

  private _applyingRemove(path: string): void {
    const n = this._applyingPaths.get(path) ?? 0;
    if (n <= 1) this._applyingPaths.delete(path);
    else this._applyingPaths.set(path, n - 1);
  }

  // Tracks the timestamp when we last wrote a file via _applyServerFile.
  // Used to suppress platform-generated delete events (iOS iCloud eviction,
  // Android post-write cleanup) for files we *just* wrote — those look like
  // real deletes to stat() because the OS actually removes the local copy,
  // but they are spurious: the file still exists on the server.  A 60-second
  // grace window is long enough to catch any platform cleanup burst.
  private _recentlyApplied = new Map<string, number>();

  // Conflict copies minted during the current sync pass. Capped so a stale or
  // diverged device can't mass-mint conflict copies on catch-up (the 2026-08-20
  // web-client storm minted 300+). Reset at the start of each sync().
  private _conflictMintsThisPass = 0;
  private _conflictCapWarned = false;
  private readonly MAX_CONFLICT_MINTS_PER_PASS = 20;

  // ── E2EE key cache ────────────────────────────────────────────────────────
  // PBKDF2 derivation is expensive (~100–200 ms).  Cache the derived key and
  // only re-derive when the password changes.
  private _e2eeKey: CryptoKey | null = null;
  private _e2eeKeyPassword = "";
  private _e2eeKeyVersion = 0;

  /**
   * Start the encryption key derivation in the background (PBKDF2 at 600k
   * rounds is slow by design — on the order of a second on a phone), so it
   * overlaps Obsidian's startup indexing and the connect instead of stalling
   * the first encrypted file. The key stays in memory only, as before; a blob
   * at another format version still derives its key on demand. Idempotent.
   */
  prewarmEncryptionKey(): void {
    void this._getEncryptionKey().catch(() => undefined);
  }

  private async _getEncryptionKey(): Promise<CryptoKey | null> {
    const { encryptionEnabled } = this.plugin.settings;
    const encryptionPassword = this.plugin.getEncryptionPassword();
    if (!encryptionEnabled || !encryptionPassword) {
      this._e2eeKey = null;
      this._e2eeKeyPassword = "";
      this._e2eeKeyVersion = 0;
      return null;
    }
    // Derive at the current write version so the key's salt/iterations match the
    // magic encryptToBytes stamps. Re-derive when the version flips (v2↔v3) too,
    // not just on a password change.
    const version = getWriteVersion();
    if (this._e2eeKey && this._e2eeKeyPassword === encryptionPassword && this._e2eeKeyVersion === version) {
      return this._e2eeKey;
    }
    this._e2eeKey = await deriveKey(encryptionPassword, version);
    this._e2eeKeyPassword = encryptionPassword;
    this._e2eeKeyVersion = version;
    return this._e2eeKey;
  }


  constructor(public plugin: IonSyncPlugin) {
    this.ws = new WsManager(plugin);
    this.storage = new Storage(plugin.app, plugin.settings, plugin.manifest.dir ?? '');
    this.xNotify = new XNotify(this);
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  async enabled(value: boolean): Promise<void> {
    if (this.isEnabled === value) return;
    this.isEnabled = value;
    if (value) await this.load();
    else this.unload();
  }

  async load(): Promise<void> {
    if (!this.isEnabled || this.inited) return;
    this.inited = true;

    this.ws.isEnabled = this.plugin.settings.syncEnabled;
    this.exclusionFilter = new ExclusionFilter(this.plugin.settings, this.plugin.app.vault.configDir);

    this.prewarmEncryptionKey();

    await this.storage.init();
    this.deleteQueue = await this.storage.loadDeleteQueue();
    this._lastSyncedSeq = this.plugin.settings.lastSyncedSeq ?? 0;
    this._needsFullReconcile = true; // first sync after load does the offline scan
    // Legacy pre-flag installs that already synced (have metadata AND were NOT
    // mid-bootstrap) predate bootstrapComplete — mark them complete so they
    // aren't treated as a fresh first-sync (which would wipe their delete queue).
    // A PARTIAL bootstrap (bootstrapInProgress) must NOT be promoted: its
    // metadata is incomplete, and promoting it is exactly the silent
    // incomplete-sync bug — a stalled bootstrap looked "fully synced" on reload
    // and permanently under-fetched from its half-way cursor.
    if (
      !this.plugin.settings.bootstrapComplete &&
      !this.plugin.settings.bootstrapInProgress &&
      this.storage.hasAnyMetadata()
    ) {
      this.plugin.settings.bootstrapComplete = true;
      await this.plugin.saveSettings();
    }

    // Inverse guard (critical): bootstrap was marked complete AND we hold a
    // non-zero cursor, but local sync metadata is GONE (metadata.json reset,
    // corrupted, or orphaned as a conflicted-copy). Cursor sync would then ask
    // "catch me up since <cursor>" and the server would send only newer changes
    // — leaving the device permanently missing every file at seq <= cursor while
    // it happily reports "fully synced". Without any metadata we cannot trust the
    // cursor, so force a full bootstrap from seq 0 (the server replays everything).
    if (this.plugin.settings.bootstrapComplete && this._lastSyncedSeq > 0 && !this.storage.hasAnyMetadata()) {
      this.plugin.log(
        `[IonSync] Cursor is ${this._lastSyncedSeq} but local metadata is empty — forcing full re-bootstrap from seq 0`
      );
      this._lastSyncedSeq = 0;
      this.plugin.settings.lastSyncedSeq = 0;
      this.plugin.settings.bootstrapComplete = false;
      this.plugin.settings.lastSyncedEndpoint = "";
      await this.plugin.saveSettings();
    }

    this._registerVaultEvent("create");
    this._registerVaultEvent("modify");
    this._registerVaultEvent("delete");
    this._registerVaultEvent("rename");
    this._registerRawEvent();

    // When the app is backgrounded, flush any debounced file events over the
    // WebSocket while it is still alive. (A much earlier "background sync"
    // design POSTed pending edits via sendBeacon to an unauthenticated HTTP
    // endpoint that discarded them — and then cleared the pending queue,
    // silently losing edits. The beacon below is its safe replacement: token-
    // authenticated, applied through the real upload path, and never trusted
    // as confirmation — the WS flush and confirm-on-reconnect still run.)
    // Single owner of the hidden-side sequencing: flush any debounced pending
    // upload over the WS while it's still open, THEN (mobile only) disconnect.
    // These must run strictly in that order — previously the disconnect lived
    // in WsManager's own visibilitychange listener, racing this one with no
    // guarantee the flush finished first, which silently dropped whatever edit
    // was mid-debounce when the app backgrounded. Awaiting executeAll() here
    // before calling ws.disconnect() closes that race entirely. See the
    // comment on WsManager's constructor for the other half of this.
    //
    // Mobile adds two guarantees on top (the OS can freeze the app before the
    // WS bytes leave the device, after _sendFileEvent has already marked the
    // edit synced):
    //   1. Before any await, synchronously record every pending/just-sent path
    //      as "unconfirmed" in vault localStorage. On the next connect those are
    //      re-sent first (idempotent — see _replayBackgroundConfirm), so an edit
    //      can never be silently stranded.
    //   2. The flush runs with capture on and full-content uploads, and the
    //      captured uploads are also sendBeacon'd to the server — the one path
    //      the platform delivers after freezing the page — so the edit reaches
    //      other devices now, not whenever this phone is next opened.
    // Desktop keeps the plain flush: its socket stays up and drains normally.
    this.eventRefs["visibility-change"] = () => {
      if (document.visibilityState !== "hidden") {
        // Back before the grace period ran out: keep the socket (WsManager
        // probes it and reconnects if it died).
        this._clearHideDisconnect();
        return;
      }
      const mobile = Platform.isMobile;
      if (mobile) {
        const now = Date.now();
        // Pending (debounced) edits last: for a path with both, the unsent
        // newer edit is what the replay must deliver.
        this._rememberUnconfirmed([
          ...this.ws.recentUploadDetails(BG_RECENT_MS).map((d) => ({ ...d, t: now, sent: true })),
          ...this.xTimeouts.keys().map((path) => ({ path, t: now })),
        ]);
      }
      void (async () => {
        if (this.ws.isConnected) {
          let capture: FileDataUploadMsg[] | null = null;
          if (mobile) { this._forceFullDepth++; capture = this.ws.beginCapture(); }
          try {
            await this.xTimeouts.executeAll();
          } finally {
            if (capture) {
              this._forceFullDepth--;
              const captured = this.ws.endCapture(capture);
              // Each flushed upload was recorded (sent or unsent) the moment
              // its send resolved — see _sendFileEvent — so there is nothing
              // left to record here.
              this._beaconUploads(captured);
            }
          }
        }
        // Only disconnect if we're still hidden. If the app came back while the
        // flush ran, the foreground reconnect is already under way, and
        // disconnecting here would leave the app sitting offline.
        //
        // Against a server that can answer a liveness probe, keep the socket for
        // a grace period instead, so a quick trip to another app and back needs
        // no reconnect at all. Everything pending was flushed above either way.
        // (On iOS the timer is frozen while suspended; it then fires on return,
        // when the app is visible again, so it disconnects nothing.)
        if (mobile && document.visibilityState === "hidden") {
          if (this.ws.isConnected && this.ws.serverCaps.includes(APP_PING_CAP)) {
            this._clearHideDisconnect();
            // The flush recorded everything it sent. From here until the app is
            // back (and the socket proven alive) nothing may write through it:
            // refused sends are queued/recorded exactly as with a closed socket.
            this.ws.holdOutbound = true;
            this._hideDisconnectTimer = window.setTimeout(() => {
              this._hideDisconnectTimer = null;
              if (document.visibilityState === "hidden") this.ws.disconnect();
            }, HIDE_GRACE_MS);
          } else {
            this.ws.disconnect();
          }
        }
      })();
    };
    document.addEventListener("visibilitychange", this.eventRefs["visibility-change"] as EventListener);

    const onFocus = Utils.debounce((() => { void this._onFocusChanged(); }), 500);
    this.eventRefs["active-leaf-change"] = this.plugin.app.workspace.on("active-leaf-change", onFocus);
    this.eventRefs["layout-change"] = this.plugin.app.workspace.on("layout-change", onFocus);

    // Safety net (30s, or 5 min in low-power mode); the "raw" event (see
    // _registerRawEvent) is the primary, near-instant config-change detector.
    // The poll catches anything raw misses (mobile).
    this.applyPowerProfile();
    this._syncWatchdog = window.setInterval(() => this._checkSyncStall(), 15_000);

    // Attachment uploads held for a metered connection go out as soon as the
    // connection stops being metered.
    const conn = (navigator as unknown as { connection?: EventTarget }).connection;
    if (conn && typeof conn.addEventListener === "function") {
      this._connectionListener = () => { void this.drainHeldUploads(); };
      conn.addEventListener("change", this._connectionListener);
    }

    this.ws.on((event) => {
      switch (event.type) {
        case "connected":      void this._onConnected(); break;
        case "disconnected":   this._onDisconnected(); break;
        case "resumed":        void this._onResumed(); break;
        case "message":        void this._queueMessage(event.msg); break;
        case "update_available": void this._onUpdateAvailable(event.update); break;
        case "incompatible":   this.xNotify.showNotification("#ff9800", "Incompatible plugin version"); break;
      }
    });

    this.ws.connect();
  }

  unload(): void {
    // Persist any metadata accumulated during this session.  Without this,
    // metadata written via the 10-second requestSave() debounce is lost if
    // Obsidian closes before sync_done fires (large initial syncs, disconnects,
    // etc.), causing a full re-sync on the next open.
    void this.storage.flushMetadata();
    this.storage.abortTree();
    this.storage.tree = {};
    this.storage.close(); // close IndexedDB connection (no-op on the json path)
    this.xTimeouts.clear();
    this._recentlyApplied.clear();
    for (const t of this._rawDebounce.values()) window.clearTimeout(t);
    this._rawDebounce.clear();
    for (const t of this._throttleTimers.values()) window.clearTimeout(t);
    this._throttleTimers.clear();
    this._uploadAgain.clear();
    if (this._connectionListener) {
      const conn = (navigator as unknown as { connection?: EventTarget }).connection;
      conn?.removeEventListener?.("change", this._connectionListener);
      this._connectionListener = null;
    }
    if (this._reconcileDebounce) { window.clearTimeout(this._reconcileDebounce); this._reconcileDebounce = null; }
    if (this.configCheckInterval !== null) {
      window.clearInterval(this.configCheckInterval);
      this.configCheckInterval = null;
    }
    if (this._syncWatchdog !== null) {
      window.clearInterval(this._syncWatchdog);
      this._syncWatchdog = null;
    }
    if (this._cursorCheckpointTimer !== null) {
      window.clearTimeout(this._cursorCheckpointTimer);
      this._cursorCheckpointTimer = null;
    }
    this._inCursorSession = false;
    this._clearHideDisconnect();

    if (this.eventRefs["visibility-change"]) {
      document.removeEventListener("visibilitychange", this.eventRefs["visibility-change"] as EventListener);
    }

    if (!this.inited) return;
    this.inited = false;

    for (const type of ["create", "modify", "delete", "rename", "raw"]) {
      const ref = this.eventRefs[type];
      if (ref) this.plugin.app.vault.offref(ref);
      delete this.eventRefs[type];
    }
    const alc = this.eventRefs["active-leaf-change"];
    if (alc) this.plugin.app.workspace.offref(alc);
    const lc = this.eventRefs["layout-change"];
    if (lc) this.plugin.app.workspace.offref(lc);

    this.ws.disconnect();
    this.isSyncing = false;
  }

  destroy(): void {
    this.unload();
    this.xNotify.cleanup();
    this.ws.destroy();
    this.messageQueue = [];
  }

  // ── Incoming Messages ─────────────────────────────────────────────────────

  private async _queueMessage(msg: ServerMsg): Promise<void> {
    // Live file pushes (not part of the ordered cursor stream) jump ahead of a
    // large sync backlog, so a peer's edit shows up promptly even while this
    // device is mid-bootstrap. Same-path ordering is protected by the per-path
    // seq guard in _handleServerMessage.
    if (msg.type === "file_push" && !msg.session) {
      this.messageQueue.unshift(msg);
    } else {
      this.messageQueue.push(msg);
    }
    if (this.isProcessingQueue) return;
    this.isProcessingQueue = true;
    while (this.messageQueue.length > 0) {
      const next = this.messageQueue.shift();
      if (next) {
        try { await this._handleServerMessage(next); }
        catch (e) { console.error("[XSync] message processing error:", e); }
      }
    }
    this.isProcessingQueue = false;
  }

  private async _handleServerMessage(msg: ServerMsg): Promise<void> {
    this.responseListeners = this.responseListeners.filter((cb) => !cb(msg));

    switch (msg.type) {
      case "file_event_result":
        // Fire the upload without awaiting — lets the message queue keep processing
        // while multiple uploads run concurrently.  The server bounds concurrency
        // via UPLOAD_BATCH (pendingUploads set) so we never flood the connection.
        if (msg.result === "client_newer") void this._uploadFile(msg.path, "server-request");
        else if (msg.result === "conflict") {
          // Server detected a concurrent edit and kept its version. Our local
          // content was preserved server-side as a "(Conflicted Copy …)" file,
          // which arrives via file_push along with the server's head version.
          this.plugin.log(`[Conflict] ${msg.path} was edited elsewhere — local edits saved as a conflicted copy`);
          this.addActivity("down", msg.path);
          this.xNotify.showNotification(STATUS_WARN, `Sync conflict: ${msg.path} — your edits were saved to Conflicts on the server for review`);
        }
        else if (msg.result === "structural_conflict") {
          // The path was renamed/moved on another device while we edited it. The
          // rename completed to `renamedTo`; our concurrent edit was preserved as
          // a "(Conflicted Copy …)" beside it, arriving via file_push.
          const target = (msg as { renamedTo?: string }).renamedTo ?? "the new location";
          this.plugin.log(`[Conflict] ${msg.path} was renamed to ${target} while edited here — edit saved as a conflicted copy`);
          this.addActivity("down", msg.path);
          this.xNotify.showNotification(STATUS_WARN, `Sync conflict: ${msg.path} was moved to ${target} — your edits were saved to Conflicts on the server for review`);
        }
        break;
      case "file_push": {
        this._lastSyncProgress = Date.now(); // feed the stall watchdog
        // Skip applying a push that is older than what we already applied for
        // this path — happens when a live edit jumped ahead of the bootstrap
        // stream and an older session push for the same file arrives later.
        const prior = this._appliedSeq.get(msg.file.path);
        const stale = typeof msg.seq === "number" && prior !== undefined && msg.seq < prior;
        if (!stale) {
          await this._applyServerFile(msg.file, msg.content, (msg as { contentBytes?: Uint8Array }).contentBytes);
          // Only record seq for LIVE pushes (the ones that can jump ahead). Ordered
          // session pushes never overtake each other, so tracking them would just
          // bloat the map to vault size during a bootstrap — wasteful on low RAM.
          if (typeof msg.seq === "number" && !msg.session) this._appliedSeq.set(msg.file.path, msg.seq);
        }
        if (typeof msg.seq === "number") {
          if (msg.session) {
            // Ordered session push. Only advance/checkpoint the cursor if this file
            // ACTUALLY applied AND no earlier file in this batch failed — otherwise
            // we'd checkpoint past a file we don't have (the silent under-fetch).
            // The first failure freezes the cursor so the whole remainder re-fetches
            // on the next sync, and blocks the batch from finalizing as "complete".
            if (!this._lastApplyFailed && !this._sessionHadApplyFailure) {
              if (msg.seq > this._lastSyncedSeq) this._lastSyncedSeq = msg.seq;
              this._scheduleCursorCheckpoint();
            } else {
              this._sessionHadApplyFailure = true;
            }
          } else if (this._inCursorSession) {
            // Live push arriving mid-session: applied now, but its seq is ahead of
            // the ordered stream — defer it to sync_done so we don't checkpoint a
            // gap over un-applied session files. Skip if it failed to apply.
            if (!this._lastApplyFailed && msg.seq > this._liveMaxSeq) this._liveMaxSeq = msg.seq;
          } else {
            // Live push while idle (already caught up): safe to advance + persist
            // only if it actually applied.
            if (!this._lastApplyFailed && msg.seq > this._lastSyncedSeq) {
              this._lastSyncedSeq = msg.seq;
              this._scheduleCursorCheckpoint();
            }
          }
        }
        // Low-power mode: a short pause between files of a catch-up batch keeps
        // the UI and disk responsive on a slow device. Live pushes (someone
        // else's edit arriving) are applied without delay.
        if (msg.session && this.plugin.settings.lowPowerMode) {
          await new Promise((r) => window.setTimeout(r, 15));
        }
        break;
      }
      case "request_sync":
        // Admin-triggered resync (dashboard "Sync" button). Run a normal sync
        // cycle so anything the server changed since our last cursor — e.g. a
        // dashboard file delete — gets pulled down. sync() is a no-op if one
        // is already in flight, so this is safe to receive redundantly.
        void this.sync();
        break;
      case "sync_done":
        this._lastSyncProgress = Date.now(); // feed the stall watchdog
        if (typeof msg.cursor === "number" && msg.cursor > this._lastSyncedSeq) {
          this._lastSyncedSeq = msg.cursor;
        }
        if (msg.more) {
          // Bounded batch finished and more remain — checkpoint progress and pull
          // the next batch. Only one batch is ever in flight, capping memory.
          // Stay in-session; do NOT finalize (uploads/reconcile wait for the end).
          this._scheduleCursorCheckpoint();
          // Pace to the device: writing the batch triggers Obsidian's indexer, so
          // yield the main thread back to it before pulling more — otherwise a
          // slow device (e.g. an old Surface) crawls under the combined load.
          // Done off the message queue so live edits stay responsive meanwhile.
          void this._waitForIdle().then(() => {
            if (this.ws.isConnected && this._inCursorSession) {
              this.ws.send({ type: "sync_cursor", since: this._lastSyncedSeq });
            }
          });
          break;
        }
        // Final batch — fold in any live edges that landed during the session
        // (everything ≤ those seqs is now on disk), then finalize.
        this._inCursorSession = false;
        if (this._liveMaxSeq > this._lastSyncedSeq) this._lastSyncedSeq = this._liveMaxSeq;
        this._liveMaxSeq = 0;
        // If any ordered file failed to apply, the batch is NOT complete — do not
        // let it finalize as "fully synced" (that's the silent under-fetch).
        {
          const sessionComplete = !this._sessionHadApplyFailure;
          this._sessionHadApplyFailure = false;
          await this._onSyncDone(sessionComplete);
        }
        break;
      case "verify_manifest": {
        // Accumulate the streamed active-file manifest; on the final chunk, diff
        // against the local vault and pull anything we're missing.
        if (!this._verifyManifest) this._verifyManifest = new Map();
        for (const f of msg.files) this._verifyManifest.set(f.path, f.sha1);
        if (msg.last) await this._finishVerify();
        break;
      }
    }
  }

  private async _applyServerFile(file: FileEntry, content: string, contentBytes?: Uint8Array): Promise<void> {
    // Reset the per-call failure flag. The caller reads it after awaiting to decide
    // whether the cursor may advance past this file (see the file_push handler).
    this._lastApplyFailed = false;
    // Circuit breaker tripped (encryption): stop applying and freeze the cursor —
    // do not advance past files we're skipping — until the user fixes it.
    if (this._e2eeHalted) { this._lastApplyFailed = true; return; }
    // Emergency guard: drop developer folders
    if (file.path.includes("node_modules/") || file.path.includes(".git/")) return;
    if (this.exclusionFilter?.isExcluded(file.path)) return;

    // The payload as raw bytes, whichever way it arrived: a binary-frame push
    // carries them directly; a legacy JSON push carries base64, decoded once
    // here. Everything below (decrypt, write) works on bytes — no base64
    // round trips, which on a phone were a real CPU and memory cost for every
    // downloaded photo or PDF (twice over with encryption on).
    let payload: Uint8Array = contentBytes && contentBytes.length > 0
      ? contentBytes
      : (content ? Utils.fromBase64(content) : new Uint8Array(0));

    // When true, re-upload the file encrypted after writing so the server's
    // stored copy is upgraded from plaintext to ciphertext.
    let shouldReencrypt = false;

    // ── E2EE decrypt ──────────────────────────────────────────────────────
    // If the incoming content carries our encryption magic, decrypt it before
    // passing it to the write path.
    if (file.action !== "deleted" && payload.length > 0 && isEncryptedBytes(payload)) {
      const key = await this._getEncryptionKey();
      if (!key) {
        // Encrypted content arrived but this device has no key configured. Rather
        // than silently skip file-by-file (which under-fetches) and spam a warning
        // per file, trip the circuit breaker: pause and tell the user once.
        this._lastApplyFailed = true;
        await this._haltForEncryption(
          "encrypted files are arriving but no encryption password is set on this device. Enable E2EE and enter the password in settings, then re-enable sync."
        );
        return;
      }
      try {
        // `key` above only guards that E2EE is configured; decrypt derives the
        // version-correct key from the password (handles legacy v1 blobs too).
        payload = new Uint8Array(await decryptFromBytes(payload, this.plugin.getEncryptionPassword()));
      } catch (e) {
        // Wrong password (or a corrupted blob). Halt instead of writing garbage and
        // flooding one error per file — the whole vault would be undecryptable.
        console.error(`[IonSync] E2EE: decryption failed for ${file.path}:`, e);
        this._lastApplyFailed = true;
        await this._haltForEncryption(
          "the encryption password on this device doesn't match the server. Fix it in settings, then re-enable sync."
        );
        return;
      }
    } else if (file.action !== "deleted" && payload.length > 0) {
      // Reverse guard: this device has E2EE enabled but the incoming content is
      // plaintext (no magic header). This typically means the server is pushing
      // an old pre-E2EE version (e.g. a deleted file stored before encryption was
      // enabled). Rather than skipping, we accept the plaintext, write it to the
      // vault, then immediately re-upload it encrypted so the server's stored copy
      // is upgraded and future pushes will always be ciphertext.
      const key = await this._getEncryptionKey();
      if (key) {
        console.warn(`[IonSync] E2EE: received unencrypted file — writing and scheduling re-encrypt: ${file.path}`);
        shouldReencrypt = true;
        // Fall through: the payload is already plaintext; the write path handles it.
      }
    }

    try {
      const localStat = await this.plugin.app.vault.adapter.stat(file.path);

      const localMeta = this.storage.readMetadata(file.path);

      // Echo guard: the incoming sha1 is exactly what we last synced for this
      // path — the push carries nothing we don't already have (our own upload
      // reflected back through a peer's resend, or a head re-push after a
      // stale-config reject). While the user is typing, the local file is
      // always ahead of its metadata, so applying an echo would overwrite new
      // keystrokes with older content AND mint a spurious conflicted copy —
      // one per echo (the July 2026 storm). Skip it entirely: if the local
      // file has moved on, its own debounced upload is already queued.
      if (
        file.action === "active" && file.fileType === "file" &&
        localStat && localStat.type === "file" &&
        localMeta && file.sha1 && localMeta.sha1 === file.sha1
      ) {
        return;
      }

      if (file.action !== "deleted" && file.fileType === "file" && localStat && localStat.type === "file") {
        if (!localMeta || localStat.mtime > localMeta.mtime) {
          const isBinary = Utils.isBinary(file.path);
          let isSame = false;

          // Capture the content here so _createConflictedCopy can reuse it.
          // If we let _createConflictedCopy re-read the file independently, Obsidian
          // may rewrite the file in the background between this read and that read,
          // producing a "conflict copy" that contains the server's content rather than
          // the local content we were trying to preserve (a phantom conflict).
          let capturedContent: string | ArrayBuffer | null = null;
          let localSha: string | null = null;
          if (isBinary) {
            const buf = await this.storage.readBinary(file.path);
            capturedContent = buf;
            localSha = buf ? ((await Utils.getSHABinary(buf)) ?? null) : null;
          } else {
            const txt = await this.storage.read(file.path);
            capturedContent = txt;
            localSha = txt !== null ? ((await Utils.getSHA(txt)) ?? null) : null;
          }
          if (localSha !== null && localSha === file.sha1) isSame = true;

          // Stale, not edited: the local content still equals what we last synced
          // (localMeta.sha1) — only its *mtime* moved (the web client's storage
          // bumps mtimes; re-encryption does too), which the mtime>metadata check
          // above mistakes for an offline edit. This is NOT a real edit, so do
          // not back it up — the (newer) incoming version simply wins. Without
          // this, a device that fell behind while another device batch-edited
          // many notes mints a conflict copy of EVERY stale note on catch-up
          // (the 2026-08-20 web-client storm: 300+ junk copies of unchanged notes).
          const localUnchangedSinceSync =
            localMeta != null && localSha !== null && localSha === localMeta.sha1;

          // Hidden/config files (.obsidian/**) flap constantly between devices;
          // conflicted copies of them are junk that multiplies on every flap.
          // Let the incoming version win silently for those paths.
          const isConfigLike = file.path.startsWith(".") || file.path.includes("/.");
          if (!isSame && !isConfigLike && !localUnchangedSinceSync) {
            // Backstop cap: a genuine concurrent-edit backup is rare and small.
            // A burst of many mints in one pass means the device is stale/diverged;
            // stop minting (adopt the server version) and warn once, so a bad
            // catch-up can never mass-produce conflict copies again.
            if (this._conflictMintsThisPass >= this.MAX_CONFLICT_MINTS_PER_PASS) {
              if (!this._conflictCapWarned) {
                this._conflictCapWarned = true;
                this.plugin.log(`[Conflict] mint cap (${this.MAX_CONFLICT_MINTS_PER_PASS}) reached — device looks stale/diverged; adopting server versions without more copies. Consider a reseed.`);
                this.xNotify.showNotification(STATUS_WARN, "Sync: too many conflicts this pass — taking server versions. If this device is behind, reseed it.");
              }
            } else {
              this._conflictMintsThisPass++;
              this.plugin.log(`[Conflict] ${file.path} modified offline. Backing up.`);
              const preserved = await this._createConflictedCopy(file.path, localSha ?? "", capturedContent ?? undefined, localStat.mtime);
              if (!preserved) {
                // The local edit couldn't be sent to the server as a conflict
                // record, so overwriting it now would lose it. Leave the file
                // alone and mark the apply failed: the cursor won't advance past
                // it, and the next sync retries once the socket is usable.
                this._conflictMintsThisPass--;
                this._lastApplyFailed = true;
                return;
              }
            }
          }

          if (isSame) {
            // The local file already holds exactly this content — only the
            // metadata needs to catch up. Skip the disk write: rewriting
            // identical bytes churns the mtime and fires a vault event that
            // can echo the file straight back to the server.
            await this.storage.writeMetadata(file);
            return;
          }
        }
      }

      if (file.action === "deleted") {
        // Never recursively trash an entire folder — trashFile() on a TFolder
        // removes all of its contents in one call, causing mass data loss if a
        // folder entry is accidentally or spuriously marked deleted on the server.
        // Individual file deletions propagate correctly; folder-level deletes are
        // simply ignored and the folder will disappear naturally once all files
        // inside it are deleted.
        if (file.fileType === "folder") return;
        // Register the path before deleting so the vault "delete" event that
        // fires from storage.delete() is suppressed in _processLocalEvent.
        // Without this, the deletion would be re-queued in the delete queue,
        // then re-sent to the server, then re-pushed back — an infinite loop.
        this._applyingAdd(file.path);
        await this.storage.delete(file.path, file);
        this.addActivity("delete", file.path);
      } else if (file.fileType === "folder") {
        if (localStat && localStat.type === "file") return;
        // Pre-register every path component so that:
        //  (a) vault "create" events from new folder creation are suppressed, and
        //  (b) vault "delete" events from ENOTDIR collision handling (trashFile)
        //      in FSAdapter.makeFolder are suppressed — otherwise the trashFile
        //      call would fire a vault "delete" event that gets queued and sent to
        //      the server as action:"deleted", incorrectly marking the file deleted.
        const parts = file.path.split("/");
        for (let i = 1; i <= parts.length; i++) {
          this._applyingAdd(parts.slice(0, i).join("/"));
        }
        await this.storage.makeFolder(file.path, file);
      } else {
        if (localStat && localStat.type === "folder") return;

        // Show applying-file progress in the status bar.
        this.syncApplyCount++;
        // Throttle to every 5th file to avoid excessive repaints on large syncs.
        if (this.syncApplyCount === 1 || this.syncApplyCount % 5 === 0) {
          const name = file.path.split("/").pop() ?? file.path;
          this.xNotify.updateSyncProgress(`↓ ${name}`);
        }

        // Retry once on write failure (Android FILE_NOTCREATED can be transient
        // if the mkdir races with the write on a slow filesystem).
        let writeErr: unknown;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            this.plugin.log(`Applying file ${file.path}, attempt ${attempt + 1}`);
            // Register before writing so the vault event is caught by the guard
            // in _processLocalEvent and suppressed (prevents spurious re-uploads).
            this._applyingAdd(file.path);
            if (Utils.isBinary(file.path)) await this.storage.writeBinaryBytes(file.path, payload, file);
            else await this.storage.writeBytes(file.path, payload, file, /* withShadow */ false);
            writeErr = null;
            break;
          } catch (e) {
            this.plugin.warn(`Failed write for ${file.path} on attempt ${attempt + 1}:`, e);
            // Write failed — no vault event will fire, so release this write's
            // refcount (an overlapping apply may still own one).
            this._applyingRemove(file.path);
            writeErr = e;
            // On first failure ensure parent dirs exist then retry.
            if (attempt === 0) {
              const parent = file.path.split("/").slice(0, -1).join("/");
              if (parent) await this.storage.makeFolder(parent, { ...file, fileType: "folder", action: "active" });
              await new Promise(r => window.setTimeout(r, 80));
            }
          }
        }
        if (writeErr) {
          this._applyingRemove(file.path); // final cleanup if both attempts failed
          throw Utils.toError(writeErr);
        }

        // Mark this path as recently applied so any platform-generated delete
        // event within the next 60 seconds is treated as spurious (e.g. iCloud
        // eviction on iOS).  The entry is checked — and cleaned up — inside
        // _processLocalEvent before the stat check.
        this._recentlyApplied.set(file.path, Date.now());

        this._reloadObsidianConfig(file.path);
        this.addActivity("down", file.path, fmtBytes(payload.length));
        this.syncDownCount++;

        // If we accepted an unencrypted server push, re-upload it encrypted
        // after a short delay so any in-progress sync messages have settled.
        // This upgrades the server's stored copy to ciphertext and prevents
        // future "unencrypted file received" alerts for this file.
        if (shouldReencrypt) {
          window.setTimeout(() => { void this.pushFile(file.path); }, 1500);
        }
      }
    } catch (e) {
      console.error(`[IonSync] Error applying server file (${file.path}):`, e);
      // A genuine failure to write — mark it so the caller does not advance the
      // cursor past this file (which would drop it from the vault permanently).
      this._lastApplyFailed = true;
    }
  }

  /**
   * Saves a copy of the local file before the server version overwrites it.
   *
   * `capturedContent` is the content already read by the caller for the sha1
   * comparison.  Reusing it avoids a second disk read and — more importantly —
   * eliminates the race where Obsidian rewrites the file between the sha1 check
   * and this function, which would cause the conflict copy to contain the
   * server's content rather than the local edits we're trying to preserve.
   */
  private async _createConflictedCopy(
    originalPath: string,
    localSha: string,
    capturedContent?: string | ArrayBuffer,
    mtime: number = Date.now()
  ): Promise<boolean> {
    // Preserve the local (losing) side of a conflict by uploading it to the
    // server as a reviewable conflict record (mode:"conflict"). The incoming
    // (winning) version is written locally by the caller afterward. No
    // "(Conflicted Copy).md" is created in the vault — conflicts live on the
    // server and are reviewed from the dashboard Conflicts panel.
    //
    // Returns false only when the record could NOT be handed to the socket
    // (closed, or held during the mobile hide grace). The caller must then NOT
    // overwrite the local file — that would destroy the only copy of the edit.
    if (capturedContent == null) return true;
    const e2eeKey = await this._getEncryptionKey();
    let contentBytes: Uint8Array | undefined;
    if (Utils.isBinary(originalPath)) {
      const buf = capturedContent instanceof ArrayBuffer ? capturedContent : null;
      if (!buf) return true;
      contentBytes = e2eeKey ? await encryptToBytes(e2eeKey, buf) : new Uint8Array(buf);
    } else {
      const txt = typeof capturedContent === "string" ? capturedContent : null;
      if (txt === null) return true;
      const bytes = new TextEncoder().encode(txt);
      contentBytes = e2eeKey ? await encryptToBytes(e2eeKey, bytes) : bytes;
    }
    const entry: FileEntry = { path: originalPath, sha1: localSha, mtime, action: "active", fileType: "file" };
    if (!this.ws.send({ type: "file_data", mode: "conflict", file: entry, content: "", ...(contentBytes ? { contentBytes } : {}) })) {
      return false;
    }
    this.addActivity("up", `conflict: ${originalPath}`);
    return true;
  }

  // ── Sync Engine ───────────────────────────────────────────────────────────

  async sync(): Promise<void> {
    if (!this.ws.isConnected || this.isSyncing) return;
    this.isSyncing = true;
    this._conflictMintsThisPass = 0; // reset the per-pass conflict-copy mint cap
    this._conflictCapWarned = false;
    this._sessionHadApplyFailure = false; // clean slate for this session's under-fetch guard
    this.syncUpCount = 0;
    this.syncDownCount = 0;
    this.syncApplyCount = 0;

    // Brand-new device: no prior metadata means we have never completed a sync.
    // Used to block the delete-queue drain during first sync (prevents spurious
    // platform delete events from wiping the vault on first connect).
    // First sync = bootstrap not yet completed. Using a persisted flag (rather
    // than "has any metadata") means an interrupted, partially-applied bootstrap
    // is still treated as first-sync, keeping the delete-queue safety guard.
    this._isFirstSync = !this.plugin.settings.bootstrapComplete;
    if (this._isFirstSync) {
      this.plugin.log("[IonSync] First sync (bootstrap incomplete) — delete queue drain deferred until sync_done");
      // Persist that a bootstrap is underway so an interrupted one is remembered
      // as PARTIAL on the next load (see the promotion guard in enabled()).
      if (!this.plugin.settings.bootstrapInProgress) {
        this.plugin.settings.bootstrapInProgress = true;
        await this.plugin.saveSettings();
      }
    }
    // Seed the watchdog clock so it doesn't trip before the first batch lands.
    this._lastSyncProgress = Date.now();

    try {
      for (const [, ev] of Object.entries(this.unsentSessionEvents)) {
        await this._processLocalEvent(ev.action, ev.file, false);
      }
      this.unsentSessionEvents = {};

      await this.acquireWakeLock();
      this.xNotify.notifyStatus(NotifyType.SYNCING);

      // Cursor sync (phase 2): ask the server for everything changed since our
      // cursor instead of sending the whole tree and having the server diff it.
      // A different endpoint means the cursor is meaningless → bootstrap from 0.
      // The UPLOAD direction is reconciled locally in _onSyncDone, AFTER the
      // server's changes are applied — that ordering is what stops a fresh device
      // from re-uploading (and clobbering) the config it just received.
      const endpoint = this._endpointKey();
      if (this.plugin.settings.lastSyncedEndpoint !== endpoint) {
        this.plugin.log(
          `[IonSync] Endpoint changed (${this.plugin.settings.lastSyncedEndpoint || "none"} → ${endpoint}) — bootstrapping from seq 0`
        );
        this._lastSyncedSeq = 0;
      }
      this._inCursorSession = true;
      this._liveMaxSeq = 0;
      this._appliedSeq.clear();
      // The open note first: if it changed elsewhere, the server pushes it ahead
      // of the ordered catch-up, so what's on screen is current almost at once.
      // Not if it has local edits still on their way up (pending debounce,
      // queued offline edit, or modified since last synced): pulling the remote
      // version first would force the conflict path on the note being edited.
      // The ordered stream still delivers it in its turn, exactly as before.
      const activeFile = this.plugin.app.workspace.getActiveFile();
      const active = activeFile?.path;
      const activeMeta = active ? this.storage.readMetadata(active) : null;
      const activeDirty = !!active && (
        this.xTimeouts.keys().includes(active) ||
        active in this.unsentSessionEvents ||
        !activeMeta || (activeFile?.stat.mtime ?? 0) > activeMeta.mtime
      );
      const priority = active && !activeDirty && !this.exclusionFilter?.isExcluded(active) ? [active] : [];
      this.ws.send({
        type: "sync_cursor",
        since: this._lastSyncedSeq,
        ...(priority.length > 0 ? { priority } : {}),
      });
    } catch {
      this.isSyncing = false;
      this._inCursorSession = false;
      this.releaseWakeLock();
      this.xNotify.notifyStatus(this.ws.isConnected ? NotifyType.CONNECTED : NotifyType.NOT_CONNECTED);
    }
  }

  /**
   * A sync-scope setting changed (Hidden files, a config/file-type toggle,
   * keepConfigLocal, the exclusion list, or max file size). Force the next sync
   * to re-scan the vault (computeTree via _reconcileUploads) so newly-INCLUDED
   * files upload without an Obsidian restart, then kick a sync. Debounced so
   * flipping several toggles — or typing in the exclusion box — coalesces to a
   * single pass. Newly-EXCLUDED files already on the server are intentionally
   * left as-is: computeOfflineDeletes skips excluded paths, so turning a category
   * off stops future syncing without deleting existing copies from other devices.
   */
  scheduleFullReconcile(): void {
    // The filter compiles the exclusion patterns once, so rebuild it now: an
    // edited exclusion list used to reach only the startup scan, never live
    // events, until Obsidian was restarted.
    if (this.inited) this.exclusionFilter = new ExclusionFilter(this.plugin.settings, this.plugin.app.vault.configDir);
    if (this._reconcileDebounce) window.clearTimeout(this._reconcileDebounce);
    this._reconcileDebounce = window.setTimeout(() => {
      this._reconcileDebounce = null;
      this._needsFullReconcile = true;
      if (this.ws.isConnected && this.plugin.settings.autoSync && !this.isSyncing) void this.sync();
    }, 1500);
  }

  private async _onSyncDone(complete = true): Promise<void> {
    const wasFirstSync = this._isFirstSync;
    this._isFirstSync = false;  // device is now fully synced
    // NOTE: isSyncing stays TRUE until the end of this method. It suppresses the
    // 5-second config poller (_checkConfigFiles) while we reconcile uploads, so a
    // fresh device cannot upload its local config before the server's config has
    // been applied — the original cause of fresh devices clobbering settings.

    // Clear any stale _applyingPaths entries.  Normally each entry is consumed
    // as its vault event fires, but folder paths added during makeFolder calls
    // may never receive a matching event (e.g. folder already existed).
    this._applyingPaths.clear();

    // Download direction complete — persist the cursor we are now caught up to,
    // and mark the bootstrap finished so future syncs are treated as deltas.
    if (this._cursorCheckpointTimer !== null) {
      window.clearTimeout(this._cursorCheckpointTimer);
      this._cursorCheckpointTimer = null;
    }
    this.plugin.settings.lastSyncedSeq = this._lastSyncedSeq;
    this.plugin.settings.lastSyncedEndpoint = this._endpointKey();
    if (complete) {
      // Only mark the device fully bootstrapped when every ordered file applied.
      this.plugin.settings.bootstrapComplete = true;
      this.plugin.settings.bootstrapInProgress = false; // bootstrap truly finished
    }
    await this.plugin.saveSettings();

    // UPLOAD direction: only reconcile uploads once the DOWNLOAD is fully applied.
    // If a file failed this batch (complete === false) the cursor is frozen at the
    // last good file; uploading now would race an incomplete vault.
    // Capture whether this pass performs the once-per-app-load disk scan. The
    // offline-delete reconciliation below reuses that fresh snapshot and must
    // never run without it (a stale/empty tree would look like a mass delete).
    let didOfflineScan = false;
    if (complete) {
      didOfflineScan = this._needsFullReconcile;
      // now that server changes are applied and metadata reflects them, scan the
      // vault and upload only paths whose content genuinely differs.
      await this._reconcileUploads();
    }

    // After a first-ever sync, discard every delete-queue entry that accumulated
    // during the initial write burst.  The platform (iOS iCloud eviction, Android
    // post-write cleanup) fires delayed "delete" events for files it just wrote,
    // which pile up in the delete queue while _isFirstSync was blocking the drain.
    // Now that _isFirstSync is false those would be drained immediately and sent
    // to the server as real deletes — causing mass deletion on every other device.
    // A brand-new device has zero legitimate deletes: it just received the world
    // from the server.  Wipe the queue; the server is authoritative for anything
    // that turns out to be truly missing.
    if (wasFirstSync) {
      const blocked = Object.keys(this.deleteQueue);
      if (blocked.length > 0) {
        this.plugin.log(`[IonSync] First sync complete — discarding ${blocked.length} queued delete(s) from initial write burst: ${blocked.slice(0, 3).join(", ")}${blocked.length > 3 ? " ..." : ""}`);
        this.deleteQueue = {};
        await this.storage.saveDeleteQueue(this.deleteQueue);
      }
    }

    // After the first sync, schedule a cleanup of the recently-applied map
    // once the 60-second grace window has expired, so we don't hold 20k+
    // path strings in memory indefinitely on devices with large vaults.
    if (wasFirstSync) {
      window.setTimeout(() => { this._recentlyApplied.clear(); }, 65_000);
    }

    // Offline-delete reconciliation (sync-audit gap S4): a file still active in
    // our synced metadata but gone from disk after a COMPLETE download was
    // deleted while this device was offline. Propagate it — otherwise the server
    // keeps it active and resurrects it. Gated on a fresh full scan so a
    // not-yet-downloaded file is never mistaken for a delete; the queued deletes
    // drain through the re-stat guard in _processDeleteQueue just below.
    if (complete && !wasFirstSync && didOfflineScan) {
      await this._reconcileOfflineDeletes();
    }

    // Drain any offline delete-queue entries that accumulated while disconnected.
    // We do this here (after reconciliation) rather than in _onConnected so that:
    //   1. _isFirstSync is already cleared (or the queue was wiped by wasFirstSync)
    //   2. The server has pushed any files it still considers active, so the
    //      stat-check inside _processDeleteQueue can drop stale iCloud evictions
    //      for files that just got re-downloaded.
    if (!wasFirstSync && Object.keys(this.deleteQueue).length > 0) {
      await this._processDeleteQueue();
    }

    this.releaseWakeLock();
    this.xNotify.setSyncSummary(this.syncUpCount, this.syncDownCount);
    this.syncUpCount = 0;
    this.syncDownCount = 0;
    this.syncApplyCount = 0;
    this.storage.tree = {};
    await this.storage.flushMetadata();
    // Backlog is drained; drop the per-path seq guard (live edits now apply in
    // order anyway). Bounds memory after a large bootstrap.
    this._appliedSeq.clear();
    this.isSyncing = false;
    // Attachment uploads held for a metered connection: send them if this
    // (re)connection isn't metered. Not awaited: it runs alongside live sync.
    void this.drainHeldUploads();

    if (!complete) {
      // A file in this bootstrap failed to apply, so we did NOT mark it complete —
      // the device will not falsely report "fully synced". The cursor is frozen at
      // the last good file; re-fetch from there. Skip if the E2EE breaker tripped
      // (wait for the user to fix the password and re-enable — avoids a hot loop).
      this.plugin.log("[IonSync] bootstrap batch incomplete (a file failed to apply) — re-fetching from the last good cursor");
      if (!this._e2eeHalted && this.ws.isConnected) {
        void this._waitForIdle().then(() => {
          if (this.ws.isConnected && !this._e2eeHalted && !this.isSyncing) void this.sync();
        });
      }
      return;
    }

    // Integrity safety net: once per launch, after the first sync settles, audit
    // the local vault against the server's active set and self-heal any silent
    // under-fetch. Fire-and-forget so it never blocks the sync path.
    if (this._verifyPendingThisLoad) {
      this._verifyPendingThisLoad = false;
      void this._verifyAgainstServer();
    }
  }

  /**
   * E2EE circuit breaker. On the FIRST decryption failure (wrong or missing key)
   * we stop the sync rather than write files we can't read and flood the user with
   * one warning per file. Pauses sync (persisted) and shows a single, sticky,
   * actionable notice. Cleared on the next fresh connect (see `_onConnected`), so
   * a corrected password retries automatically.
   */
  private async _haltForEncryption(reason: string): Promise<void> {
    if (this._e2eeHalted) return; // one notice, one pause — never a spam of them
    this._e2eeHalted = true;
    console.error(`[IonSync] E2EE halt — ${reason}`);
    // delay 0 = sticky notice (stays until dismissed).
    this.xNotify.showNotification(STATUS_ERROR, `IonSync paused — ${reason}`, 0);
    // Pause sync so we stop receiving and applying content we cannot decrypt.
    this.plugin.settings.syncEnabled = false;
    await this.plugin.saveSettings(); // flips ws.setEnabled(false) → disconnect
  }

  /**
   * Manual completeness check (command palette: "Verify vault against server").
   * Asks the server for its active-file manifest, diffs it against a FRESH disk
   * scan, and reports the result visibly: "vault complete" or how many files are
   * missing (which it then repairs, download-only, capped — same safety as the
   * auto-audit). This is the confidence check that the sync is truly complete.
   */
  async verifyNow(): Promise<void> {
    if (!this.ws.isConnected) {
      this.xNotify.showNotification(STATUS_WARN, "Verify: connect to the server first.");
      return;
    }
    if (this._verifying) {
      this.xNotify.showNotification(STATUS_WARN, "Verify: a check is already running…");
      return;
    }
    this._verifyManual = true;
    this.xNotify.showNotification(STATUS_SYNC, "Verifying vault against server…", 3_000);
    await this._verifyAgainstServer();
  }

  /**
   * Ask the server for its full active-file manifest (path + sha1). The response
   * streams back as `verify_manifest` chunks; the diff + repair happens in
   * `_finishVerify` once the final chunk lands. We snapshot a fresh disk scan
   * first so the comparison reflects what's actually on disk — not what metadata
   * (or the cursor) *claims* is there, which is exactly what went stale in the
   * 2026-08 under-fetch.
   */
  private async _verifyAgainstServer(): Promise<void> {
    if (this._verifying || !this.ws.isConnected) return;
    this._verifying = true;
    this._verifyManifest = new Map();
    try {
      // Fresh disk truth for the diff (reuses the same walk as reconcile).
      await this.storage.computeTree();
      // Snapshot NOW, while we know the tree is fully populated. If the scan
      // produced implausibly few files, abort — comparing against a broken/empty
      // local index would flag the whole vault "missing" and pull it all down.
      const paths = Object.keys(this.storage.tree);
      if (paths.length === 0) {
        this.plugin.log("[IonSync] verify: local scan empty — skipping audit");
        this._verifying = false;
        this._verifyManifest = null;
        return;
      }
      this._verifyLocalPaths = new Set(paths);
      this.ws.send({ type: "verify_request" });
    } catch (e) {
      this.plugin.log(`[IonSync] verify: failed to start (${Utils.errorMessage(e)})`);
      this._verifying = false;
      this._verifyManifest = null;
      this._verifyLocalPaths = null;
    }
  }

  /**
   * Diff the accumulated server manifest against the local disk tree and pull
   * back anything missing or content-drifted. Download-only: we never delete a
   * local file the server lacks here (that path stays a normal-sync concern), so
   * a stale audit can only ever ADD, never remove.
   */
  private async _finishVerify(): Promise<void> {
    const manifest = this._verifyManifest;
    const localPaths = this._verifyLocalPaths;
    const manual = this._verifyManual;
    this._verifyManifest = null;
    this._verifyLocalPaths = null;
    this._verifyManual = false;
    this._verifying = false;
    if (!manifest || !localPaths) return;

    // ONLY repair files genuinely ABSENT from disk (the silent under-fetch this
    // exists for), compared against the immutable start-of-audit snapshot. A
    // sha1 difference is drift (timestamps, plugin rewrites, a real edit) and is
    // normal-sync's job — never a blind download that could clobber a newer or
    // git-restored local file.
    const missing: string[] = [];
    for (const [path] of manifest) {
      if (this.exclusionFilter?.isExcluded(path)) continue;
      if (!localPaths.has(path)) missing.push(path);
    }

    if (missing.length === 0) {
      this.plugin.log(`[IonSync] verify: complete — vault matches server (${manifest.size} active files)`);
      if (manual) this.xNotify.showNotification(STATUS_OK, `Vault complete — all ${manifest.size} files present and matching the server.`);
      return;
    }

    // SAFETY CAP: an implausibly large "missing" set means the LOCAL index is
    // wrong (empty metadata, a cleared tree, a path-format mismatch) — not that
    // the server is authoritative. Auto-pulling then is exactly the 2026-08
    // near-disaster. Refuse, and surface it so a human can investigate.
    if (missing.length > XSync.VERIFY_REPAIR_CAP) {
      this.plugin.log(`[IonSync] verify: ${missing.length}/${manifest.size} reported missing — implausibly many; REFUSING auto-repair (likely a local index problem, not a real under-fetch). No files pulled.`);
      this.xNotify.showNotification(STATUS_WARN, `Sync audit found ${missing.length} discrepancies — not auto-repairing (looks like a local index issue). No changes made.`);
      return;
    }

    this.plugin.log(`[IonSync] verify: ${missing.length} file(s) truly missing vs server — repairing: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " …" : ""}`);
    this.xNotify.showNotification(STATUS_WARN, `Restoring ${missing.length} missing file${missing.length === 1 ? "" : "s"} from server…`);
    // Ask the server to re-push exactly these paths; they arrive as file_push
    // and are written by _applyServerFile like any other download.
    this.ws.send({ type: "verify_missing", paths: missing });
  }

  /**
   * Resolve once the app has idle time (or after `timeoutMs` as a safety net).
   * Used to pace the batched bootstrap: each applied batch fires a burst of vault
   * events that Obsidian indexes, and pulling the next batch before that settles
   * makes a slow device crawl. Yielding to idle keeps it responsive. Falls back
   * to a short delay where requestIdleCallback is unavailable (some mobile
   * webviews).
   */
  private _waitForIdle(timeoutMs = 2_000): Promise<void> {
    return new Promise((resolve) => {
      const ric = (window as unknown as {
        requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
      }).requestIdleCallback;
      if (typeof ric === "function") ric(() => resolve(), { timeout: timeoutMs });
      else window.setTimeout(resolve, 50);
    });
  }

  /** Stable key for the current server endpoint, used to invalidate the cursor. */
  private _endpointKey(): string {
    const { host, port, tls } = this.plugin.settings;
    return `${host}:${port}:${tls ? "tls" : "tcp"}`;
  }

  /**
   * Throttled mid-stream checkpoint of the cursor (resumable bootstrap). Fires
   * at most once every 2s while a long session streams in. It flushes metadata
   * FIRST so the persisted cursor is never ahead of durable file state — on a
   * crash the cursor points at files we definitely wrote, and the rest is simply
   * re-pulled on the next sync.
   */
  private _scheduleCursorCheckpoint(): void {
    if (this._cursorCheckpointTimer !== null) return; // throttle: already scheduled
    this._cursorCheckpointTimer = window.setTimeout(() => {
      this._cursorCheckpointTimer = null;
      void (async () => {
        try {
          await this.storage.flushMetadata();
          this.plugin.settings.lastSyncedSeq = this._lastSyncedSeq;
          this.plugin.settings.lastSyncedEndpoint = this._endpointKey();
          await this.plugin.saveSettings();
        } catch (e) {
          this.plugin.log(`[IonSync] cursor checkpoint failed: ${Utils.errorMessage(e)}`);
        }
      })();
    }, 2_000);
  }

  /**
   * Upload direction for cursor sync. Runs AFTER server changes are applied so
   * metadata reflects the server's head — that ordering prevents a fresh device
   * from re-uploading (and overwriting) config it just received. Scans the vault
   * and uploads only paths whose content differs from last-synced metadata.
   *
   * Offline DELETES are intentionally not propagated here: the legacy full-list
   * sync never propagated them either (it resurrected missing files), and a
   * tree-diff delete would be dangerous on mobile where files can transiently
   * vanish from the index (iCloud eviction). Deletes flow through vault events.
   */
  private async _reconcileUploads(): Promise<void> {
    if (!this.ws.isConnected) return;
    // Only scan once per app load. The scan exists to catch edits made while the
    // app was closed; anything edited in-session is already captured by vault
    // events, so re-scanning on every reconnect is wasted O(vault) work + a full
    // tree allocation + a config-dir stat — a real drag on slow devices.
    if (!this._needsFullReconcile) return;
    await this.storage.computeTree();

    const changed: string[] = [];
    for (const [path, entry] of Object.entries(this.storage.tree)) {
      if (entry.action !== "active" || entry.fileType !== "file") continue;
      if (this.exclusionFilter?.isExcluded(path)) continue;
      const stored = this.storage.readMetadata(path);
      // No metadata = new local file; differing sha = edited offline. computeTree
      // reuses the stored entry verbatim when mtime is unchanged, so unchanged
      // files compare equal here and are skipped.
      if (!stored || stored.sha1 !== entry.sha1) changed.push(path);
    }
    // Offline scan complete for this app session — don't repeat it on reconnects.
    this._needsFullReconcile = false;

    if (changed.length === 0) return;
    this.plugin.log(`[IonSync] Cursor reconcile: uploading ${changed.length} local change(s)`);
    for (const path of changed) {
      if (!this.ws.isConnected) break;
      try { await this._uploadFile(path, "reconcile"); }
      catch (e) { this.plugin.log(`[IonSync] reconcile upload failed for ${path}: ${Utils.errorMessage(e)}`); }
    }
  }

  /**
   * Offline-delete reconciliation (sync-audit gap S4). After a COMPLETE download
   * the server's active set has been applied and storage.tree (built by
   * _reconcileUploads this pass) is an authoritative snapshot of what is on disk.
   * A file still active in our synced metadata but no longer on disk was deleted
   * while this device was offline — the delete never went through a live vault
   * event, so the server still has it active and would push it back. Queue those
   * as deletes; _processDeleteQueue re-stats each path (dropping any that turn
   * out to still exist) before it tells the server.
   *
   * Only ever invoked with `complete && !wasFirstSync && didOfflineScan`, so the
   * snapshot is fresh and the download fully applied. The cascade safety cap
   * refuses to act when an implausible fraction of the vault looks deleted (e.g.
   * the vault folder is unmounted): the files stay on the server, nothing lost.
   */
  private async _reconcileOfflineDeletes(): Promise<void> {
    if (!this.ws.isConnected) return;
    const onDisk = new Set(Object.keys(this.storage.tree));
    if (onDisk.size === 0) return; // no fresh scan / vault unavailable — never delete
    const allMeta = this.storage.getAllMetadata();
    const total = Object.keys(allMeta).length;
    const candidates = computeOfflineDeletes(
      allMeta,
      onDisk,
      (p) => this.exclusionFilter?.isExcluded(p) ?? false
    ).filter((p) => !(p in this.deleteQueue)); // don't double-queue a live delete
    if (candidates.length === 0) return;
    if (cascadeDeleteExceedsSafetyCap(candidates.length, total)) {
      this.plugin.log(
        `[IonSync] SAFETY: offline-delete reconcile would remove ${candidates.length} of ${total} ` +
        `tracked files — refusing (vault may be unmounted or metadata glitched). ` +
        `No deletes sent; the files stay on the server.`
      );
      return;
    }
    this.plugin.log(
      `[IonSync] Offline-delete reconcile: ${candidates.length} file(s) deleted while offline — ` +
      `propagating: ${candidates.slice(0, 3).join(", ")}${candidates.length > 3 ? " ..." : ""}`
    );
    for (const path of candidates) {
      const meta = allMeta[path];
      this.deleteQueue[path] = {
        metadata: { action: "deleted", sha1: meta?.sha1 ?? "", mtime: Date.now(), fileType: "file" },
        timestamp: Date.now(),
      };
    }
    await this.storage.saveDeleteQueue(this.deleteQueue);
  }

  /**
   * Upload a path the startup reconcile found changed, or that the server asked
   * for (client_newer). Same rules as live uploads: max file size, attachments
   * held while metered, and one upload at a time behind socket backpressure —
   * a burst of server requests used to read and queue every file at once.
   */
  private async _uploadFile(path: string, trigger: UploadTrigger = "server-request"): Promise<void> {
    if (!this.ws.isConnected) return;
    // Background flush keeps its exact semantics (send now, no waiting).
    if (this._forceFullDepth > 0) return this._uploadFileNow(path, trigger);

    const st = await this.plugin.app.vault.adapter.stat(path).catch(() => null);
    if (st?.type === "file") {
      if (this._holdAttachment(path)) {
        if (!this._meteredUploads.has(path)) this.addActivity("hold", path, "upload held: metered connection");
        this._meteredUploads.add(path);
        return;
      }
      const maxBytes = (this.plugin.settings.maxFileSizeMB ?? 25) * 1024 * 1024;
      if (st.size > maxBytes) { this._logTooLarge(path, st.size); return; }
    }

    const run = this._uploadChain.then(async () => {
      if (!this.ws.isConnected) return;
      const drained = await this.ws.waitForDrain(UPLOAD_LOW_WATER, UPLOAD_DRAIN_TIMEOUT_MS);
      if (drained === "closed") return;
      await this._uploadFileNow(path, trigger);
    });
    this._uploadChain = run.catch(() => undefined);
    return run;
  }

  private async _uploadFileNow(path: string, trigger: UploadTrigger): Promise<void> {
    if (!this.ws.isConnected) return;

    const hardcodedBinaryCheck = /\.(jpeg|jpg|png|gif|bmp|webp|ico|svg|pdf|mp3|mp4|wav|mov|zip|rar|7z)$/i.test(path);
    const isBinary = Utils.isBinary(path) || hardcodedBinaryCheck;

    const stored = this.storage.readMetadata(path);
    const source: FileEntry | null = (this.storage.tree[path] ?? stored) ?? null;
    if (!source) return;
    // A copy: `source` may be the live metadata object, which must not move to
    // the new sha unless the send actually succeeds.
    const entry: FileEntry = { ...source };

    let content = "";
    // Raw bytes for a full-file (apply) upload — sent as a binary frame when the
    // server supports it, else base64ed into `content` by encodeFrame. `content`
    // is only used directly for delta patches (mode:"patch"), which stay text.
    let contentBytes: Uint8Array | undefined;
    let mode: "apply" | "patch" = "apply";
    let liveSha1 = entry.sha1;
    // Written only after a successful send (see _sendFileEvent).
    let shadowToWrite: string | null = null;

    const e2eeKey = await this._getEncryptionKey();

    if (entry.action === "active" && entry.fileType === "file") {
      if (isBinary) {
        const buf = await this.storage.readBinary(path);
        if (buf) {
          liveSha1 = (await Utils.getSHABinary(buf)) ?? "";
          contentBytes = e2eeKey
            ? await encryptToBytes(e2eeKey, buf)
            : new Uint8Array(buf);
        }
      } else {
        const currentText = await this.storage.read(path);
        if (currentText !== null) {
          liveSha1 = (await Utils.getSHA(currentText)) ?? "";

          if (e2eeKey) {
            // E2EE: always send full ciphertext — patches are meaningless on ciphertext
            contentBytes = await encryptToBytes(e2eeKey, new TextEncoder().encode(currentText));
          } else {
            // Delta sync: send a patch when it's smaller than the full file
            const shadowText = await this.storage.readShadow(path);
            if (shadowText !== null && shadowText !== currentText) {
              const dmp = new diff_match_patch();
              const diffs = dmp.diff_main(shadowText, currentText);
              dmp.diff_cleanupSemantic(diffs);
              const patches = dmp.patch_make(shadowText, currentText, diffs);
              const patchText = dmp.patch_toText(patches);
              if (patchText.length < currentText.length) {
                mode = "patch";
                content = patchText;
                this.plugin.log(`[Delta] Sending patch for ${path}`);
              } else {
                contentBytes = new TextEncoder().encode(currentText);
              }
            } else {
              contentBytes = new TextEncoder().encode(currentText);
            }
            shadowToWrite = currentText;
          }
        }
      }
    }

    entry.sha1 = liveSha1;
    // baseSha1 = the sha we last synced for this path (see _sendFileEvent).
    const sent = this.ws.send({ type: "file_data", mode, file: entry, content, ...(contentBytes ? { contentBytes } : {}), ...(stored?.sha1 ? { baseSha1: stored.sha1 } : {}) });
    const isContent = entry.action === "active" && entry.fileType === "file" && !!entry.sha1;
    if (!sent) {
      // Socket closed under us: leave the shadow and metadata at what the
      // server actually has, and queue the path for the reconnect replay.
      if (isContent) this._rememberUnconfirmed([{ path, t: Date.now(), sent: false }]);
      return;
    }
    if (isContent && this._forceFullDepth > 0) {
      // Sent during a background flush (a catch-up sync still running as the
      // app hid): record it synchronously, as _sendFileEvent does.
      const rec = this.ws.recentUploadFor(path);
      this._rememberUnconfirmed([{
        path, t: Date.now(), sha1: entry.sha1, sent: true,
        ...(stored?.sha1 ? { baseSha1: stored.sha1 } : {}),
        ...(rec?.originBaseSha1 ? { originBaseSha1: rec.originBaseSha1 } : {}),
      }]);
    }
    if (shadowToWrite !== null) await this.storage.writeShadow(path, shadowToWrite);
    if (isContent) this._noteUpload(path, entry.size ?? contentBytes?.length ?? 0, trigger);
    else this.addActivity("up", path);
    this.syncUpCount++;
    // Feed the stall watchdog: a large offline reconcile (e.g. a full reseed of a
    // 20k-file vault) uploads steadily but produces no *download* progress, so
    // without this stamp _checkSyncStall trips at 45s, and its restart clears
    // storage.tree out from under this very loop — stranding every remaining
    // upload (they find no entry and no-op). This kept reseeds stuck partway.
    this._lastSyncProgress = Date.now();
    await this.storage.writeMetadata(entry);
  }

  // ── Vault Events ─────────────────────────────────────────────────────────

  private _registerVaultEvent(type: VaultAction): void {
    this.eventRefs[type] = vaultOnFileEvent(this.plugin.app.vault, type, (file, ...args) => {
      if (!this.isEnabled) return;
      void this._processLocalEvent(type, file, false, args).catch((e: unknown) => {
        this.plugin.error(`[XSync] vault event error (${type}):`, e);
      });
    });
  }

  // Obsidian does NOT fire create/modify/delete vault events for files under the
  // config dir (.obsidian). Its undocumented "raw" event does, so we use it as
  // the primary, near-instant detector for config-file changes. The poll below
  // (_checkConfigFiles) stays on as a safety net at a longer interval — mobile
  // adapters don't always emit "raw". Notes are already covered by the typed
  // vault events, so we scope this strictly to the config dir to avoid
  // double-processing them. Echo suppression and toggle gating come for free:
  // the handler funnels into _sendFileEvent, whose mtime+size+sha1 dedup already
  // no-ops our own apply-writes (exactly as the poll relies on), and
  // exclusionFilter honours the per-config-file sync toggles.
  private _registerRawEvent(): void {
    const configPrefix = `${this.plugin.app.vault.configDir}/`;
    // "raw" is an undocumented vault event (string path); see obsidian-internals.
    this.eventRefs["raw"] = vaultOnRaw(this.plugin.app.vault, (path: string) => {
      if (!this.isEnabled) return;
      if (typeof path !== "string") return;
      // Handle config-dir changes always, and other hidden paths when "Hidden
      // files" is on (e.g. .rss-dashboard-data/) — the typed vault events don't
      // fire for any dotfile. Normal notes have no dot segment and fall through
      // to those events, so they're never double-processed here. .git/etc. are
      // dropped by the exclusion check so a git op can't storm this handler.
      const underConfig = path.startsWith(configPrefix);
      const hidden = this.plugin.settings.syncHiddenFiles && (path.startsWith(".") || path.includes("/."));
      if (!underConfig && !hidden) return;
      if (this.exclusionFilter?.isExcluded(path)) return;
      // Coalesce bursty writes (a plugin rewriting its data.json rapidly) into a
      // single _sendFileEvent, so we hash and upload once per settled change.
      const existing = this._rawDebounce.get(path);
      if (existing) window.clearTimeout(existing);
      this._rawDebounce.set(path, window.setTimeout(() => {
        this._rawDebounce.delete(path);
        void this._processRawConfig(path);
      }, this.plugin.settings.lowPowerMode ? 2_000 : 400));
    });
  }

  private async _processRawConfig(path: string): Promise<void> {
    // Same gate as the poll: only when connected, auto-sync on, and not mid-sync.
    if (!this.ws.isConnected || !this.plugin.settings.autoSync || this.isSyncing) return;
    if (this.exclusionFilter?.isExcluded(path)) return;
    try {
      const stat = await this.plugin.app.vault.adapter.stat(path);
      // FILES ONLY. A folder has no content to hash, so _sendFileEvent can't
      // dedup it (empty sha1 defeats the fast-path), and — unlike a visible
      // folder, whose normal vault "create" event is echo-suppressed via
      // _applyingPaths — a hidden folder only surfaces through this raw event,
      // which has no such guard. Sending it makes the folder record ping-pong
      // between devices forever (observed as a ~2s .rss-dashboard-data/feeds
      // re-save storm). Folders need no live event: they're created implicitly
      // when a child file lands (ensureParentDir) and captured by the reconcile.
      if (stat && stat.type === "file") await this._sendFileEvent({ path } as TAbstractFile, false, { trigger: "config-change" });
    } catch { /* removed mid-flight or adapter hiccup — the poll will catch up */ }
    this.xNotify.updatePendingCount(Object.keys(this.unsentSessionEvents).length);
  }

  async _processLocalEvent(action: VaultAction, file: TAbstractFile, forceChanged = false, args: unknown[] = []): Promise<void> {
    // ✅ Emergency Guard: Do not process local edits in developer folders
    if (file.path.includes("node_modules/") || file.path.includes(".git/")) {
      return;
    }

    if (this.exclusionFilter?.isExcluded(file.path)) return;

    // Suppress the vault create/modify event that fires immediately after
    // _applyServerFile writes a file.  Without this guard the plugin would
    // re-upload the just-received file (often with the OS's current mtime
    // instead of the server's mtime), causing the server to broadcast a
    // slightly-different entry back to other connected vaults.  On those vaults
    // the incoming mtime can trigger the offline-edit conflict detector, which
    // then creates spurious "(Conflicted Copy)" files.
    // Suppress vault events that fire as a side-effect of _applyServerFile:
    //  - create/modify: consumed immediately (one-shot) so the guard auto-clears.
    //  - delete: NOT consumed — keep the entry so a subsequent create event on
    //    the same path (folder recreation after ENOTDIR collision) is also suppressed.
    if (this._applyingPaths.has(file.path)) {
      if (action === "create" || action === "modify") this._applyingRemove(file.path);
      return;
    }

    if (action === "rename") {
      const oldPath = args[0] as string;
      const oldMeta = this.storage.readMetadata(oldPath);

      // Atomic rename: when the server advertises "file_rename", send the move
      // as one correlated message so the server can relink history and detect a
      // structural conflict (a concurrent edit of the source). Files only — a
      // folder move falls through to the legacy path below. An older server (no
      // capability) would silently drop an unknown message type, so we MUST fall
      // back to delete+create there.
      const stat = await this.plugin.app.vault.adapter.stat(file.path);
      if (this.ws.isConnected && this.ws.serverCaps.includes("file_rename") && stat?.type === "file") {
        let newSha1 = "";
        if (Utils.isBinary(file.path)) {
          const buf = await this.storage.readBinary(file.path);
          if (buf) newSha1 = (await Utils.getSHABinary(buf)) ?? "";
        } else {
          const txt = await this.storage.read(file.path);
          if (txt !== null) newSha1 = (await Utils.getSHA(txt)) ?? "";
        }
        const mtime = stat?.mtime ?? Date.now();
        const sent = this.ws.send({
          type: "file_rename",
          from: oldPath,
          to: file.path,
          sha1: newSha1,
          mtime,
          ...(oldMeta?.sha1 ? { baseSha1: oldMeta.sha1 } : {}),
          fileType: "file",
        });
        if (sent) {
          // Reflect the move locally: drop the old path's metadata, record the new.
          await this.storage.deleteMetadata(oldPath);
          await this.storage.writeMetadata({ path: file.path, sha1: newSha1, mtime, ...(typeof stat?.size === "number" ? { size: stat.size } : {}), action: "active", fileType: "file" });
          return;
        }
        // Not sent (socket closed or held): fall through to delete + create,
        // which both queue safely until the socket is usable again.
      }

      // Legacy fallback (server without "file_rename", or a folder move):
      // delete the old path, then create the new one.
      this.deleteQueue[oldPath] = {
        metadata: { action: "deleted", sha1: oldMeta?.sha1 ?? "", mtime: Date.now(), fileType: "file" },
        timestamp: Date.now(),
      };
      await this.storage.saveDeleteQueue(this.deleteQueue);
      if (this.ws.isConnected) await this._processDeleteQueue();
      await this._processLocalEvent("create", file, true);
      return;
    }

    if (action === "delete") {
      // Verify the file is actually gone before treating this as a real deletion.
      // Mobile platforms (iOS/Android) can fire spurious "delete" events for paths
      // that still exist — for example:
      //   • iCloud evicts a file to cloud-only storage right after writing it
      //   • ENOTDIR cleanup via trashFile fires an extra event on the parent path
      //   • An in-progress write triggers a transient remove+recreate at the OS level
      // Without this check, those phantom events reach the server as real deletes,
      // causing the file to be deleted on every other connected device.
      // Grace-window guard: drop delete events for files we wrote very recently.
      // On iOS, iCloud evicts newly-written files from local storage after sync_done
      // fires, triggering vault delete events whose stat() call returns null (the
      // file is genuinely gone from disk, but still safe on the server).  Without
      // this check those events become real deletes and get broadcast to every
      // other connected device.  60 seconds is wide enough to cover any eviction
      // burst but short enough that a deliberate user-delete is not delayed more
      // than one sync cycle.
      const appliedAt = this._recentlyApplied.get(file.path);
      if (appliedAt !== undefined) {
        this._recentlyApplied.delete(file.path); // one-shot: consume the entry
        if (Date.now() - appliedAt < 60_000) {
          this.plugin.log(`[IonSync] Grace-window: dropping delete for recently-applied file ${file.path} (${Date.now() - appliedAt}ms after write)`);
          return;
        }
      }

      // Folder-delete cascade. When a folder is removed Obsidian does not
      // reliably fire an individual "delete" event for each nested file, and the
      // apply side ignores folder-type deletes (see _applyServerFile). Without
      // cascading, the folder's children stay "active" on the server and get
      // re-pushed to every other device — the folder never disappears elsewhere.
      // So we sweep stored metadata for children under "<path>/" and queue a
      // per-file delete for each. The trailing "/" guard means a plain file
      // delete (no children) yields nothing here and falls through to the
      // single-file logic below. _processDeleteQueue re-stats every path before
      // sending, so any child still on disk (partial/transient delete) is dropped.
      const allMeta = this.storage.getAllMetadata();
      const childPaths = collectFolderChildren(file.path, allMeta);
      // SAFETY CAP: never let one folder-delete event wipe the knowledge base.
      // A spurious/mistaken folder removal (or a short-name path collision) once
      // cascaded ~14k deletes across every device. If a folder delete would
      // cascade an implausibly large number of files, refuse to propagate it and
      // tell the user — the server and other devices keep the files intact.
      if (cascadeDeleteExceedsSafetyCap(childPaths.length, Object.keys(allMeta).length)) {
        this.plugin.log(
          `[IonSync] SAFETY: folder delete of "${file.path}" would cascade ${childPaths.length} deletes ` +
          `(vault=${Object.keys(allMeta).length}) — NOT propagated. Delete in smaller batches or use the ` +
          `dashboard folder-delete to confirm a large removal.`
        );
        this.xNotify.showNotification(
          STATUS_WARN,
          `Blocked a ${childPaths.length}-file folder delete from syncing (safety cap) — see logs.`
        );
        return;
      }
      if (childPaths.length > 0) {
        let queued = 0;
        for (const childPath of childPaths) {
          if (this.exclusionFilter?.isExcluded(childPath)) continue;
          const childMeta = this.storage.readMetadata(childPath);
          if (!childMeta) continue;
          // Same grace-window protection as single-file deletes: don't propagate
          // a delete for a child we wrote in the last 60s (mobile eviction guard).
          const childAppliedAt = this._recentlyApplied.get(childPath);
          if (childAppliedAt !== undefined) {
            this._recentlyApplied.delete(childPath); // one-shot
            if (Date.now() - childAppliedAt < 60_000) continue;
          }
          this.deleteQueue[childPath] = {
            metadata: { action: "deleted", sha1: childMeta.sha1 ?? "", mtime: Date.now(), fileType: "file" },
            timestamp: Date.now(),
          };
          queued++;
        }
        if (queued > 0) {
          this.plugin.log(`[IonSync] Folder delete ${file.path}: cascading ${queued} child delete(s)`);
          await this.storage.saveDeleteQueue(this.deleteQueue);
          if (this.ws.isConnected) await this._processDeleteQueue();
        }
        return;
      }

      let existsStat = null;
      try {
        existsStat = await this.plugin.app.vault.adapter.stat(file.path);
      } catch {
        // stat() failure means we can't confirm the file is gone — treat as
        // spurious and drop the delete rather than risk sending a bad delete.
        this.plugin.log(`[IonSync] stat() failed for delete event on ${file.path} — dropping to be safe`);
        return;
      }
      if (existsStat) {
        this.plugin.log(`[IonSync] Dropping spurious delete event for ${file.path} (file still exists on disk)`);
        return;
      }

      const meta = this.storage.readMetadata(file.path);
      this.deleteQueue[file.path] = {
        metadata: { action: "deleted", sha1: meta?.sha1 ?? "", mtime: Date.now(), fileType: "file" },
        timestamp: Date.now(),
      };
      await this.storage.saveDeleteQueue(this.deleteQueue);
      if (this.ws.isConnected) await this._processDeleteQueue();
      return;
    }

    if (!this.plugin.settings.autoSync || !this.ws.isConnected) {
      this.unsentSessionEvents[file.path] = { action, file };
      this.xNotify.updatePendingCount(Object.keys(this.unsentSessionEvents).length);
      return;
    }

    // Lower floor (0.75s) so an edit propagates to other devices quickly while
    // still batching a typing burst (the prior 2s floor felt laggy). A larger
    // delayedSync setting is still honored. Config files keep a 5s delay — they
    // flap constantly and have no merge value.
    // Low-power mode: a longer floor for notes and config (fewer, larger batches
    // of work); the delayedSync setting still wins when it is larger.
    const lowPower = this.plugin.settings.lowPowerMode;
    const isConfig = file.path.startsWith(this.plugin.app.vault.configDir + "/");
    let delay = Math.max(this.plugin.settings.delayedSync ?? 0, lowPower ? 2 : 0.75);
    if (isConfig) delay = lowPower ? 20 : 5;
    const trigger: UploadTrigger = isConfig || file.path.startsWith(".") || file.path.includes("/.") ? "config-change" : "edit";

    this.xTimeouts.set(file.path, delay * 1_000, async () => {
      const result = await this._sendFileEvent(file, forceChanged, { trigger });
      // The socket dropped during the debounce (a network blip, a cellular
      // handoff). Queue the edit exactly like one made while offline, so the
      // next sync() sends it — otherwise it would sit unsynced until the note
      // was edited again or the app restarted.
      if (result === "offline") {
        this.unsentSessionEvents[file.path] = { action, file };
        this.xNotify.updatePendingCount(Object.keys(this.unsentSessionEvents).length);
      }
    });
  }

  /**
   * Upload a changed file. `opts` is used by the background replay:
   *   resend     — flag the upload as a re-delivery (server drops it if this
   *                exact upload already landed). "auto": replay of a pending or
   *                never-sent entry — see the branch below, driven by lastSent;
   *   lastSent   — ("auto" only) the path's last possibly-lost send;
   *   baseSha1   — the true base to send (overrides stored metadata);
   *   originBaseSha1 — the base the burst started from (server fallback);
   *   expectSha1 — only send if the file still holds exactly this content.
   * Metadata and the delta shadow advance ONLY when the upload was handed to an
   * open socket; otherwise the change stays unsynced and is queued for replay.
   */
  private async _sendFileEvent(
    file: TAbstractFile,
    forceChanged: boolean,
    opts: SendOpts = {},
  ): Promise<SendResult> {
    const path = file.path;
    // Background flush / reconnect replay keep their exact semantics: no
    // waiting and no coalescing — they race the OS freezing the app, and the
    // replay ledger depends on every send being attempted right now.
    if (this._forceFullDepth > 0 || opts.resend !== undefined) {
      return this._sendFileEventNow(file, forceChanged, opts);
    }
    if (!this.ws.isConnected) return "offline";

    // Metered connection: hold attachments until it isn't (see _drainDeferred).
    if (!forceChanged && this._holdAttachment(path)) {
      if (!this._meteredUploads.has(path)) this.addActivity("hold", path, "upload held: metered connection");
      this._meteredUploads.add(path);
      return "deferred";
    }

    // One upload per path at a time. A change that lands while this path is
    // being read, encrypted or sent marks it dirty; it re-runs once afterwards
    // and reads the file then, so only the latest content is ever sent again.
    if (this._uploadInFlight.has(path)) {
      this._uploadAgain.set(path, (this._uploadAgain.get(path) ?? false) || forceChanged);
      return "coalesced";
    }

    // Repeat-upload gap for large files: see _repeatUploadWait.
    if (!forceChanged) {
      const wait = this._repeatUploadWait(path);
      if (wait > 0) {
        this._scheduleThrottled(path, wait);
        return "deferred";
      }
    }

    this._uploadInFlight.add(path);
    try {
      // Backpressure: don't read and encrypt the next file while the socket is
      // still sending the previous one (see WsManager.waitForDrain).
      const drained = await this.ws.waitForDrain(UPLOAD_LOW_WATER, UPLOAD_DRAIN_TIMEOUT_MS);
      if (drained === "closed") return "offline";
      if (drained === "timeout") {
        this.plugin.log(`[pacing] socket still has ${fmtBytes(this.ws.bufferedAmount)} queued after ${UPLOAD_DRAIN_TIMEOUT_MS / 1000}s — sending ${path} anyway`);
      }
      return await this._sendFileEventNow(file, forceChanged, opts);
    } finally {
      this._uploadInFlight.delete(path);
      if (this._uploadAgain.has(path)) {
        const force = this._uploadAgain.get(path) === true;
        this._uploadAgain.delete(path);
        void this._sendLater(path, opts.trigger ?? "edit", force);
      }
    }
  }

  /**
   * Repeat-upload gap. A file of at least CHURN_MIN_BYTES that changes again
   * soon after its last upload waits until the gap has passed; whatever is on
   * disk then is what goes up. Notes are far below the threshold and are never
   * delayed. This bounds a plugin that rewrites a big cache every few seconds
   * (observed: a 30 MB embeddings index, re-uploaded every ~4 s) to one upload
   * per gap instead of one per write.
   */
  private _repeatUploadWait(path: string): number {
    return repeatUploadWaitMs(this._lastUpload.get(path), Date.now(), this.plugin.settings.lowPowerMode ?? false);
  }

  private _scheduleThrottled(path: string, wait: number): void {
    // Already scheduled: that upload will read the latest content when it fires.
    if (this._throttleTimers.has(path)) return;
    this.plugin.log(`[pacing] ${path} changed again soon after its last upload — next upload in ${Math.ceil(wait / 1000)}s`);
    this._throttleTimers.set(path, window.setTimeout(() => {
      this._throttleTimers.delete(path);
      void this._sendLater(path, "throttled");
    }, wait));
  }

  /** An upload started from a timer or a re-run: queue it like an offline edit
   *  if the socket is gone, so the next sync() sends it. */
  private async _sendLater(path: string, trigger: UploadTrigger, force = false): Promise<void> {
    if (!this.isEnabled) return;
    const result = await this._sendFileEvent({ path } as TAbstractFile, force, { trigger });
    if (result === "offline") {
      this.unsentSessionEvents[path] = { action: "modify", file: { path } as TAbstractFile };
      this.xNotify.updatePendingCount(Object.keys(this.unsentSessionEvents).length);
    }
  }

  /** After a successful upload: remember it for the repeat-upload gap, log it
   *  with its size and trigger, and warn once about a file that keeps churning. */
  private _noteUpload(path: string, size: number, trigger: UploadTrigger): void {
    this._lastUpload.set(path, { t: Date.now(), size });
    this.addActivity("up", path, `${fmtBytes(size)}, ${trigger}`);
    this.plugin.log(`[upload] ${path} ${fmtBytes(size)} (trigger: ${trigger})`);
    // "throttled" = it changed again within the gap after its previous upload.
    // A run of those on a big file is a cache being rewritten continuously.
    const streak = trigger === "throttled" ? (this._churnStreak.get(path) ?? 0) + 1 : 0;
    this._churnStreak.set(path, streak);
    if (streak >= CHURN_NOTICE_STREAK && size >= CHURN_NOTICE_MIN_BYTES && !this._churnWarned.has(path)) {
      this._churnWarned.add(path);
      const msg = `${path} (${fmtBytes(size)}) is being rewritten continuously and re-uploaded each time. ` +
        "If it's a plugin cache or index, add its folder to IonSync → Exclusion list.";
      this.plugin.warn(msg);
      this.xNotify.showNotification(STATUS_WARN, `IonSync: ${msg}`);
    }
  }

  private _logTooLarge(path: string, size: number): void {
    if (this._tooLargeLogged.has(path)) return;
    this._tooLargeLogged.add(path);
    this.addActivity("hold", path, `${fmtBytes(size)} — over this device's ${this.plugin.settings.maxFileSizeMB ?? 25} MB limit, not uploaded`);
    this.plugin.log(`[upload] skipped ${path}: ${fmtBytes(size)} exceeds max file size`);
  }

  // ── Metered connection (attachments on unmetered only) ─────────────────────

  /** navigator.connection says cellular or data-saver. Unknown counts as unmetered. */
  private _isMetered(): boolean {
    const c = (navigator as unknown as { connection?: { type?: string; saveData?: boolean } }).connection;
    return !!c && (c.type === "cellular" || c.saveData === true);
  }

  private _holdAttachment(path: string): boolean {
    return this.plugin.settings.attachmentUploadsUnmeteredOnly && ExclusionFilter.isAttachment(path) && this._isMetered();
  }

  /**
   * Send the attachment uploads held for a metered connection, once it isn't
   * metered (or the setting was turned off). Downloads are not held: cursor
   * pushes carry content inline, so holding them on the device would save no
   * data — that needs a server-side "metadata only" hint first.
   */
  async drainHeldUploads(): Promise<void> {
    if (this._drainingDeferred || !this.ws.isConnected) return;
    if (this.plugin.settings.attachmentUploadsUnmeteredOnly && this._isMetered()) return;
    if (this._meteredUploads.size === 0) return;
    this._drainingDeferred = true;
    try {
      const ups = [...this._meteredUploads];
      this._meteredUploads.clear();
      this.plugin.log(`[metered] sending ${ups.length} held attachment upload(s)`);
      for (const path of ups) await this._sendLater(path, "unmetered");
    } finally {
      this._drainingDeferred = false;
    }
  }

  /** Switch the config-folder safety poll between normal and low-power pace. */
  applyPowerProfile(): void {
    if (this.configCheckInterval !== null) window.clearInterval(this.configCheckInterval);
    if (!this.inited) { this.configCheckInterval = null; return; }
    const every = this.plugin.settings.lowPowerMode ? CONFIG_POLL_LOW_POWER_MS : CONFIG_POLL_MS;
    this.configCheckInterval = window.setInterval(() => { void this._checkConfigFiles(); }, every);
  }

  private async _sendFileEventNow(
    file: TAbstractFile,
    forceChanged: boolean,
    opts: SendOpts = {},
  ): Promise<SendResult> {
    if (!this.ws.isConnected) return "offline";
    const stat = await this.plugin.app.vault.adapter.stat(file.path);
    if (!stat) return "missing";

    // Max file size applies to every upload, not just the startup scan (it used
    // to be enforced only there, so a live edit of any size went straight up).
    const maxBytes = (this.plugin.settings.maxFileSizeMB ?? 25) * 1024 * 1024;
    if (stat.size > maxBytes) { this._logTooLarge(file.path, stat.size); return "toolarge"; }

    const stored = this.storage.readMetadata(file.path);
    if (!forceChanged && stored && stored.mtime === stat.mtime && stored.size === stat.size && stored.sha1) return "unchanged";

    const isBinary = Utils.isBinary(file.path);
    let sha1: string | null = null;
    let content = "";
    // Raw bytes for a full-file (apply) upload; `content` holds only a delta
    // patch (mode:"patch", which stays text). See _uploadFile for the rationale.
    let contentBytes: Uint8Array | undefined;
    let mode: "apply" | "patch" = "apply";
    // Written only after a successful send (see the method doc).
    let shadowToWrite: string | null = null;
    // Background flushes and every replay send full content (beaconable, and a
    // replayed patch could be stitched onto a shadow the server never had).
    const full = this._forceFullDepth > 0 || opts.resend !== undefined;

    const e2eeKey = await this._getEncryptionKey();

    if (isBinary) {
      const buf = await this.storage.readBinary(file.path);
      if (buf) {
        sha1 = await Utils.getSHABinary(buf);
        contentBytes = e2eeKey
          ? await encryptToBytes(e2eeKey, buf)
          : new Uint8Array(buf);
      }
    } else {
      const currentText = await this.storage.read(file.path);
      if (currentText !== null) {
        sha1 = await Utils.getSHA(currentText);

        if (e2eeKey) {
          // E2EE: full ciphertext only — no delta patching on encrypted data
          contentBytes = await encryptToBytes(e2eeKey, new TextEncoder().encode(currentText));
        } else {
          const shadowText = await this.storage.readShadow(file.path);
          if (shadowText !== null && shadowText !== currentText && !full) {
            const dmp = new diff_match_patch();
            const diffs = dmp.diff_main(shadowText, currentText);
            dmp.diff_cleanupSemantic(diffs);
            const patches = dmp.patch_make(shadowText, currentText, diffs);
            const patchText = dmp.patch_toText(patches);
            if (patchText.length < currentText.length) {
              mode = "patch";
              content = patchText;
              this.plugin.log(`[Delta] Sending patch for ${file.path}`);
            } else {
              contentBytes = new TextEncoder().encode(currentText);
            }
          } else {
            contentBytes = new TextEncoder().encode(currentText);
          }
          shadowToWrite = currentText;
        }
      }
    }

    // The file couldn't be read (an iCloud-evicted note, a transient I/O error).
    // Never send a content-less upload: with an empty sha1 the server would
    // record the head as "" and every later edit from any device would look
    // like a stale-base conflict. Leave it unsynced; a later event retries.
    if (!sha1) {
      this.plugin.log(`[IonSync] couldn't read ${file.path} — upload skipped, will retry`);
      return "unreadable";
    }

    // Background replay: the file has changed again since the unconfirmed
    // upload — that newer edit syncs on its own; this replay is moot.
    if (opts.expectSha1 && sha1 !== opts.expectSha1) return "superseded";

    // Content is byte-identical to what we last synced — only the mtime moved
    // (a `touch`, a metadata shuffle, an iCloud eviction/redownload). Sending
    // would just be an idempotent no-op the server accepts (sha1 == head) after
    // uselessly broadcasting to every peer. Skip the upload; refresh the stored
    // mtime so we don't re-hash this path on the next spurious event. Honour
    // forceChanged (version restore / pushFile) which must always send.
    if (!forceChanged && stored?.sha1 === sha1) {
      if (shadowToWrite !== null) await this.storage.writeShadow(file.path, shadowToWrite);
      await this.storage.writeMetadata({ path: file.path, sha1, mtime: stat.mtime, size: stat.size, action: "active", fileType: "file" });
      return "unchanged";
    }

    const entry: FileEntry = { path: file.path, sha1, mtime: stat.mtime, size: stat.size, action: "active", fileType: "file" };
    // baseSha1 = the sha we last synced for this path (or, for a replay, the
    // true base recorded when it was first sent). The server uses it to detect
    // concurrent edits (stale base) without trusting device clocks.
    let resend = opts.resend === true;
    let baseSha1 = opts.baseSha1 ?? stored?.sha1;
    let originBaseSha1 = opts.originBaseSha1;
    if (opts.resend === "auto") {
      // Replay of a pending / never-sent entry. `lastSent` is the last send for
      // this path that may have been lost, if any (see _rememberUnconfirmed).
      const last = opts.lastSent;
      if (last && last.sha1 === sha1) {
        // The pending event changed nothing: re-deliver that possibly-lost send.
        resend = true;
        baseSha1 = last.baseSha1 ?? baseSha1;
        originBaseSha1 = last.originBaseSha1;
      } else if (last) {
        // Newer content on top of a possibly-lost send. A resend, so the server
        // judges it against the burst's origin if that send never arrived.
        resend = true;
        originBaseSha1 = last.originBaseSha1 ?? last.baseSha1;
      } else if (stored?.sha1 === sha1) {
        // Nothing was sent and nothing changed (a touch, an iCloud re-download):
        // there is nothing to deliver, and re-sending could mint a conflict.
        return "unchanged";
      }
    }
    const sent = this.ws.send({
      type: "file_data", mode, file: entry, content,
      ...(contentBytes ? { contentBytes } : {}),
      ...(baseSha1 ? { baseSha1 } : {}),
      ...(resend ? { resend: true } : {}),
      ...(resend && originBaseSha1 && originBaseSha1 !== baseSha1 ? { originBaseSha1 } : {}),
    });
    if (!sent) {
      // The socket closed under us. Leave metadata and the delta shadow at the
      // last state the server actually has, so this still reads as unsynced,
      // and queue it for the reconnect replay (as never-sent: an ordinary upload).
      // A failed replay keeps its own entry (the replay only clears "sent").
      if (opts.resend === undefined) this._rememberUnconfirmed([{ path: file.path, t: Date.now(), sent: false }]);
      return "unsent";
    }
    if (this._forceFullDepth > 0) {
      // Background flush: record this send NOW, synchronously, before any await
      // the OS could freeze us in. Its bytes may still be in the socket buffer;
      // the reconnect replay re-delivers them (as a resend) if they never landed.
      const rec = this.ws.recentUploadFor(file.path);
      this._rememberUnconfirmed([{
        path: file.path, t: Date.now(), sha1, sent: true,
        ...(baseSha1 ? { baseSha1 } : {}),
        ...(rec?.originBaseSha1 ? { originBaseSha1: rec.originBaseSha1 } : {}),
      }]);
    }
    if (shadowToWrite !== null) await this.storage.writeShadow(file.path, shadowToWrite);
    await this.storage.writeMetadata(entry);
    this._noteUpload(file.path, stat.size, opts.trigger ?? (opts.resend !== undefined ? "replay" : "edit"));
    return "sent";
  }

  // ── Utility ──────────────────────────────────────────────────────────────

  /**
   * Stall watchdog. A cursor bootstrap advances by re-requesting the next batch
   * after each sync_done{more}. If that chain ever breaks — a dropped follow-up
   * send, a hung apply, a socket blip that isn't a clean disconnect — isSyncing
   * stays true forever, and sync() (guarded by isSyncing) can never restart it,
   * so the device sits on "Syncing" while permanently incomplete. This detects
   * no progress for 45s while connected, then resets and resumes from the last
   * checkpointed cursor. Progress (_lastSyncProgress) is stamped on every applied
   * batch and on sync_done, so a slow-but-advancing sync never trips it.
   */
  private _checkSyncStall(): void {
    if (!this.isSyncing || !this.ws.isConnected) return;
    if (Date.now() - this._lastSyncProgress < 45_000) return;
    this.plugin.log(
      `[IonSync] Sync watchdog: no progress for 45s — resetting and resuming from seq ${this._lastSyncedSeq}`
    );
    this.isSyncing = false;
    this._inCursorSession = false;
    this.messageQueue = [];
    this._lastSyncProgress = Date.now();
    void this.sync();
  }

  private _clearHideDisconnect(): void {
    if (this._hideDisconnectTimer !== null) {
      window.clearTimeout(this._hideDisconnectTimer);
      this._hideDisconnectTimer = null;
    }
  }

  /**
   * Mobile: the app came back and the socket it kept through the background
   * period answered a liveness probe — no reconnect needed. Resolve what the
   * hide flush recorded as unconfirmed (its bytes almost certainly landed over
   * this same socket; the server drops those resends silently), then a cheap
   * cursor catch-up in case anything was missed while suspended.
   */
  private async _onResumed(): Promise<void> {
    if (!this.plugin.settings.autoSync) return;
    const refused = this.ws.takeRefusedDuringHold();
    if (this.isSyncing) {
      // A session that was running when the app hid had sends refused by the
      // hold, so it may be waiting on something that will never arrive.
      // Restart it now (as the stall watchdog would, 45s later) instead of
      // leaving "Syncing" on screen. Nothing is lost: refused sends were
      // queued/recorded, and the cursor resumes from its last checkpoint.
      if (!refused) return;
      this.plugin.log("[IonSync] resumed with sends refused mid-sync — restarting the session");
      this.isSyncing = false;
      this._inCursorSession = false;
      this.messageQueue = [];
      this._lastSyncProgress = Date.now();
    }
    try { await this._replayBackgroundConfirm(); }
    catch (e) { this.plugin.log(`[bg-sync] replay error: ${Utils.errorMessage(e)}`); }
    finally { void this.sync(); }
  }

  private async _onConnected(): Promise<void> {
    // Fresh connection: clear the E2EE breaker so a corrected password gets a
    // chance to work. If it's still wrong the next bad file re-trips it.
    this._e2eeHalted = false;
    this.xNotify.notifyStatus(NotifyType.CONNECTED);
    // NOTE: the delete queue is intentionally NOT drained here.
    // Draining on connect is dangerous because _isFirstSync has not yet been set
    // (that happens inside sync()), and the queue may contain stale entries from
    // iCloud evictions in a previous session.  If we drain before reconciliation
    // the server records those files as deleted and broadcasts mass deletions to
    // every other connected device.  Instead we drain in _onSyncDone, after the
    // server has had a chance to push back any files it still considers active
    // (which makes the stat-check drop the stale delete entries naturally).
    // Real-time deletes (user deletes a file while connected) still go through
    // _processDeleteQueue immediately via _processLocalEvent — unaffected.

    if (this.plugin.settings.autoSync) {
      // Re-send anything the last background flush couldn't confirm BEFORE the
      // catch-up sync. Order matters: if another device edited the same note
      // meanwhile, uploading first lets the server preserve this device's edit
      // as a conflict record; syncing first would pull the newer version down
      // over a local file whose metadata already (wrongly) claims it's synced.
      const run = async (): Promise<void> => {
        try { await this._replayBackgroundConfirm(); }
        catch (e) { this.plugin.log(`[bg-sync] replay error: ${Utils.errorMessage(e)}`); }
        finally { void this.sync(); } // the catch-up sync must never be skipped
      };
      // onLayoutReady fires immediately when the layout is already ready (which it
      // always is on a reconnect), but it also registers a *persistent* listener on
      // the workspace event that leaks across reconnects.  Check the flag directly
      // so we only queue sync() once without accumulating stale listeners.
      if (this.plugin.app.workspace.layoutReady) {
        void run();
      } else {
        this.plugin.app.workspace.onLayoutReady(() => { void run(); });
      }
    }
  }

  // ── Mobile background flush ──────────────────────────────────────────────

  /** Read the persisted confirm list (defensively: it's plain localStorage). */
  private _loadUnconfirmed(): Map<string, ConfirmEntry> {
    const out = new Map<string, ConfirmEntry>();
    let raw: unknown;
    try { raw = this.plugin.app.loadLocalStorage(BG_CONFIRM_KEY) as unknown; } catch { return out; }
    if (!Array.isArray(raw)) return out;
    const cutoff = Date.now() - BG_CONFIRM_MAX_AGE_MS;
    for (const r of raw as unknown[]) {
      if (!r || typeof r !== "object") continue;
      const e = r as Partial<ConfirmEntry>;
      if (typeof e.path !== "string" || typeof e.t !== "number" || e.t < cutoff) continue;
      out.set(e.path, {
        path: e.path, t: e.t,
        ...(typeof e.sha1 === "string" ? { sha1: e.sha1 } : {}),
        ...(typeof e.baseSha1 === "string" ? { baseSha1: e.baseSha1 } : {}),
        ...(typeof e.originBaseSha1 === "string" ? { originBaseSha1: e.originBaseSha1 } : {}),
        ...(typeof e.sent === "boolean" ? { sent: e.sent } : {}),
      });
    }
    return out;
  }

  private _saveUnconfirmed(entries: Map<string, ConfirmEntry>): void {
    let list = Array.from(entries.values());
    if (list.length > BG_CONFIRM_MAX) {
      list = list.sort((a, b) => a.t - b.t).slice(-BG_CONFIRM_MAX);
      this.plugin.log(`[bg-sync] confirm list over ${BG_CONFIRM_MAX}; oldest entries dropped`);
    }
    try { this.plugin.app.saveLocalStorage(BG_CONFIRM_KEY, list.length > 0 ? list : null); }
    catch (e) { this.plugin.log(`[bg-sync] could not save unconfirmed uploads: ${Utils.errorMessage(e)}`); }
  }

  /** Merge entries into the persisted "unconfirmed upload" list. Synchronous on
   *  purpose: it runs as the app is being backgrounded, before any await the OS
   *  could freeze us during. Vault-scoped localStorage survives the app being
   *  killed. The newer record for a path replaces the older one entirely: it
   *  describes the latest attempt, which is what the replay must deliver (a
   *  sent record after an unsent one means that content DID go out; an unsent
   *  one after a sent one means newer content never left). Within one call,
   *  later entries win. */
  private _rememberUnconfirmed(entries: ConfirmEntry[]): void {
    if (entries.length === 0) return;
    const all = this._loadUnconfirmed();
    for (const n of entries) {
      const old = all.get(n.path);
      if (old && old.t > n.t) continue; // never let a stale record replace a newer one
      // A pending / never-sent record carries no send of its own. If it replaces
      // one that DID send (possibly lost), keep that send's sha and bases: the
      // replay needs them to re-deliver it, or to judge the newer edit against
      // the base its burst started from (see _sendFileEvent's "auto").
      if (n.sent !== true && old?.sha1 && !n.sha1) {
        all.set(n.path, {
          ...n, sha1: old.sha1,
          ...(old.baseSha1 ? { baseSha1: old.baseSha1 } : {}),
          ...(old.originBaseSha1 ? { originBaseSha1: old.originBaseSha1 } : {}),
        });
        continue;
      }
      all.set(n.path, n);
    }
    this._saveUnconfirmed(all);
  }

  /**
   * Beacon the uploads captured during the background flush. Best effort: the
   * beacon is never treated as confirmation (the confirm set above covers a
   * lost one), and it is skipped entirely against a server that issued no token.
   * Sent as a plain string → text/plain, a CORS "simple request", so no preflight
   * is needed from the app's origin.
   */
  private _beaconUploads(msgs: FileDataUploadMsg[]): void {
    const token = this.ws.bgToken;
    if (!token || msgs.length === 0) return;
    if (typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") return;

    // Last write per path wins; the flush forces full uploads, so no patches.
    const latest = new Map<string, FileDataUploadMsg>();
    for (const m of msgs) if (m.mode === "apply" && !m.resend) latest.set(m.file.path, m);

    // Budget with an estimate BEFORE encoding: this runs in the moment before
    // the OS freezes the app, so never spend it base64ing a file that can't fit.
    // Anything skipped is still covered by the WS flush and the replay.
    const files: BackgroundSyncReq["files"] = [];
    let budget = BG_BEACON_MAX_BYTES - 64 - token.length;
    for (const m of latest.values()) {
      if (files.length >= BG_BEACON_MAX_FILES) break;
      const raw = m.contentBytes?.length ?? 0;
      const encodedLen = raw > 0 ? Math.ceil(raw / 3) * 4 : m.content.length;
      const cost = encodedLen + m.file.path.length * 2 + 256; // + entry JSON overhead
      if (cost > budget) continue;
      const content = raw > 0 && m.contentBytes ? Utils.toBase64(m.contentBytes) : m.content;
      files.push({ file: m.file, content, ...(m.baseSha1 ? { baseSha1: m.baseSha1 } : {}) });
      budget -= cost;
    }
    if (files.length === 0) return;
    const body = JSON.stringify({ v: 1, token, files } satisfies BackgroundSyncReq);
    if (body.length > BG_BEACON_MAX_BYTES) return; // estimate was off; never send an oversized beacon

    try {
      const queued = navigator.sendBeacon(this.ws.backgroundSyncUrl, body);
      this.plugin.log(`[bg-sync] beacon ${queued ? "queued" : "refused"} for ${files.length} file(s)`);
    } catch (e) {
      this.plugin.log(`[bg-sync] beacon failed: ${Utils.errorMessage(e)}`);
    }
  }

  /**
   * Re-deliver uploads whose arrival was never confirmed, BEFORE the catch-up
   * sync. Each entry is replayed per its `sent` state (see ConfirmEntry):
   *   - may-have-landed → a `resend` on the recorded true base, only if the file
   *     still holds that content. The server silently drops it if this exact
   *     upload already landed (head, or its landed-upload record — so a note
   *     deleted or edited elsewhere since is never resurrected or conflicted);
   *     otherwise it lands, or is kept as one conflict record if another device
   *     has since written a newer version.
   *   - never-sent / pending → the current content, as a resend when it sits on
   *     an earlier possibly-lost send (so the server can fall back to that
   *     burst's origin base), else as an ordinary upload; nothing at all if the
   *     content never changed (see `resend: "auto"`).
   * Only runs against a server that understands resends: to an older one a
   * replay would look like brand-new content. Entries are cleared only once
   * resolved; unreadable ones (e.g. evicted files) wait for a later connect.
   */
  private _replayBackgroundConfirm(): Promise<void> {
    // One replay at a time: a reconnect's replay and a resume's replay can
    // otherwise overlap (hide → show within the grace while the first runs).
    if (!this._replayInFlight) {
      this._replayInFlight = this._replayBackgroundConfirmOnce()
        .finally(() => { this._replayInFlight = null; });
    }
    return this._replayInFlight;
  }

  private async _replayBackgroundConfirmOnce(): Promise<void> {
    if (!this.ws.serverCaps.includes(BG_RESEND_CAP)) return;
    // A device that hasn't finished its first sync has nothing of its own to
    // replay; keep any stale entries until it has.
    if (!this.plugin.settings.bootstrapComplete) return;
    const loaded = this._loadUnconfirmed();
    if (loaded.size === 0) return;

    const done = new Map<string, ConfirmEntry>(); // resolved entries, as loaded
    let attempted = 0;
    for (const e of loaded.values()) {
      if (!this.ws.isConnected || attempted >= BG_REPLAY_BATCH) break;
      attempted++;
      const file = this.plugin.app.vault.getAbstractFileByPath(e.path);
      if (!(file instanceof TFile) || this.exclusionFilter?.isExcluded(e.path)) { done.set(e.path, e); continue; }
      let result: SendResult;
      try {
        result = e.sent === true
          ? await this._sendFileEvent(file, true, {
            resend: true,
            ...(e.baseSha1 ? { baseSha1: e.baseSha1 } : {}),
            ...(e.originBaseSha1 ? { originBaseSha1: e.originBaseSha1 } : {}),
            ...(e.sha1 ? { expectSha1: e.sha1 } : {}),
          })
          : await this._sendFileEvent(file, true, {
            resend: "auto",
            ...(e.sha1 ? {
              lastSent: {
                sha1: e.sha1,
                ...(e.baseSha1 ? { baseSha1: e.baseSha1 } : {}),
                ...(e.originBaseSha1 ? { originBaseSha1: e.originBaseSha1 } : {}),
              },
            } : {}),
          });
      } catch (err) {
        this.plugin.log(`[bg-sync] replay failed for ${e.path}: ${Utils.errorMessage(err)}`);
        continue;
      }
      if (result === "sent" || result === "superseded" || result === "missing" || result === "unchanged") done.set(e.path, e);
      // "unreadable" / "unsent" / "offline" → keep for the next connect.
    }

    // Remove only what we resolved, and only if nobody re-recorded it while we
    // were replaying (a live edit that failed to send meanwhile must survive).
    const current = this._loadUnconfirmed();
    for (const [path, e] of done) {
      const now = current.get(path);
      if (now && now.t === e.t && now.sent === e.sent && now.sha1 === e.sha1) current.delete(path);
    }
    this._saveUnconfirmed(current);
    if (done.size > 0) this.plugin.log(`[bg-sync] resolved ${done.size} unconfirmed upload(s) on reconnect`);
  }

  private _onDisconnected(): void {
    // Distinguish a deliberate pause from a dropped connection.
    this.xNotify.notifyStatus(
      this.plugin.settings.syncEnabled ? NotifyType.CONNECTION_LOST : NotifyType.PLUGIN_DISABLED
    );
    this.isSyncing = false;
    this._inCursorSession = false;
    // Drop any buffered server messages (e.g. a large bootstrap backlog). Without
    // this, a pause/disconnect keeps grinding through every already-received
    // file_push — applying files and resetting the status to "Syncing" — even
    // though the socket is closed. The cursor resumes from its last checkpoint on
    // reconnect, so nothing is lost.
    this.messageQueue = [];
    this.releaseWakeLock();
  }

  private async _onUpdateAvailable(update: UpdateInfo): Promise<void> {
    // SECURITY (SECURITY.md #4): a server-pushed bundle has full vault +
    // filesystem access once loaded. Never write it without verifying it was
    // signed by the pinned key — a rogue/MITM server over ws:// cannot forge the
    // signature, and a missing or invalid one fails closed.
    const main = update.files.find((f) => f.name === "main.js");
    if (!main) {
      this.plugin.log("[Update] rejected: bundle has no main.js");
      return;
    }
    const bundle = Utils.fromBase64(main.content);
    if (!verifyPluginBundle(bundle, update.signature, PLUGIN_UPDATE_PUBKEY)) {
      this.plugin.log("[Update] REJECTED: missing/invalid signature — refusing to write server-pushed code");
      this.xNotify.showNotification(STATUS_WARN, "Blocked an unsigned plugin update — not applied");
      return;
    }
    // Only allowlisted names may be written, and the non-main.js files only when
    // the whole-set signature verifies. Anything else (e.g. a forged data.json,
    // which holds this plugin's settings) is dropped: it could point the plugin
    // at another server or switch E2EE off without touching main.js.
    const allowed = new Set<string>(UPDATE_FILE_NAMES);
    const candidates = update.files.filter((f) => allowed.has(f.name));
    let toWrite = [main];
    if (update.filesSignature) {
      const asBytes = candidates.map((f) => ({ name: f.name, bytes: Utils.fromBase64(f.content) }));
      if (!verifyPluginFiles(asBytes, update.filesSignature, PLUGIN_UPDATE_PUBKEY)) {
        this.plugin.log("[Update] REJECTED: update file-set signature invalid — nothing written");
        this.xNotify.showNotification(STATUS_WARN, "Blocked a plugin update with an invalid signature — not applied");
        return;
      }
      toWrite = candidates;
    } else if (candidates.length > 1) {
      this.plugin.log("[Update] server sent no file-set signature — writing the signed main.js only");
    }

    // Already written this session and waiting on a restart — don't re-download
    // or re-notify on every reconnect (the server keeps reporting it until the
    // running build changes, which only happens once the user reloads).
    if (this._downloadedUpdateSig === update.signature) return;

    // Write the verified files to disk only. The plugin does NOT disable and
    // re-enable itself to hot-load the new code: Obsidian's developer policy
    // forbids that (it's the pattern used to run downloaded code silently).
    // The update takes effect the next time the plugin is loaded, so prompt the
    // user to reload rather than swapping the running code underneath them.
    await this.storage.updatePlugin(toWrite);
    this._downloadedUpdateSig = update.signature;
    this.xNotify.showNotification(STATUS_WARN, "IonSync update downloaded — restart Obsidian (or toggle the plugin off/on) to apply");
  }

  private async _processDeleteQueue(): Promise<void> {
    if (!this.ws.isConnected || this.isProcessingDeleteQueue) return;
    // Never drain the delete queue during the very first sync session.
    // A brand-new device is only *receiving* the world — any delete events it
    // fires during the initial write burst are noise (platform timing, iCloud
    // placeholders, ENOTDIR cleanup, etc.).  Letting them through would cause
    // the server to mark live files as deleted and broadcast that to every peer.
    if (this._isFirstSync) {
      const blocked = Object.keys(this.deleteQueue);
      if (blocked.length > 0) {
        this.plugin.log(`[IonSync] _isFirstSync: blocking delete queue drain (${blocked.length} entries): ${blocked.slice(0, 5).join(", ")}${blocked.length > 5 ? " ..." : ""}`);
      }
      return;
    }
    const paths = Object.keys(this.deleteQueue);
    if (paths.length === 0) return;
    this.isProcessingDeleteQueue = true;
    try {
      for (const path of paths) {
        // Safety check: only send the delete if the file is actually gone from
        // disk.  Spurious vault "delete" events (e.g. from ENOTDIR collision
        // during folder creation, a.k.a. Bug 5) can land in the delete queue for
        // files that still exist.  Sending a delete for a live file corrupts the
        // server state — the server marks it deleted, then pushes the deletion
        // back to this device, which then actually deletes the file, causing
        // real data loss and a re-download loop on every connect.
        const stat = await this.plugin.app.vault.adapter.stat(path);
        if (stat) {
          // File still exists — spurious delete event.  Drop it silently.
          this.plugin.log(`Dropping spurious delete queue entry for ${path} (file still exists)`);
          delete this.deleteQueue[path];
          continue;
        }

        const entry = this.deleteQueue[path]!;
        const file: FileEntry = { path, sha1: entry.metadata.sha1 ?? "", mtime: entry.metadata.mtime ?? Date.now(), action: "deleted", fileType: "file" };
        // Not handed to an open socket (closed, or held during the mobile hide
        // grace): keep it queued for the next drain rather than dropping it.
        if (!this.ws.send({ type: "file_data", mode: "apply", file, content: "" })) break;
        await this.storage.writeMetadata(file);
        delete this.deleteQueue[path];
      }
      await this.storage.saveDeleteQueue(this.deleteQueue);
    } finally {
      this.isProcessingDeleteQueue = false;
    }
  }


  private async _onFocusChanged(): Promise<void> {
    // Must be awaited: executeAll() now actually sends the debounced edit
    // (previously it only cancelled the timer, silently dropping whatever was
    // mid-debounce every time the user switched notes — the most common way a
    // local edit fell out of sync until a later incoming push exposed the
    // divergence as a spurious conflict).
    await this.xTimeouts.executeAll();
    await this._checkConfigFiles();
  }

  /**
   * After writing a config file received from the server, ask Obsidian to
   * reload the relevant subsystem so the change takes effect without a restart.
   *
   * - appearance.json  → requestLoadTheme() re-reads the file and applies the
   *                      accent colour, base theme, and font settings live.
   * - themes/** / snippets/** → readCssSources() reloads all CSS sources.
   *
   * Both APIs are internal (not in the public typings) — the optional-chaining
   * calls are intentional so a future Obsidian rename doesn't throw at runtime.
   */

  private _reloadObsidianConfig(path: string): void {
    const configDir = this.plugin.app.vault.configDir;

    // NOTE: a synced community-plugins.json (or a newly-arrived plugin's
    // manifest.json) is written to disk by normal file sync and applied by
    // Obsidian the next time it starts. The plugin does NOT drive other plugins'
    // enable/disable lifecycle to hot-apply it — Obsidian's developer policy
    // forbids running downloaded code without the user's awareness. So a synced
    // enable/disable takes effect on restart.

    const css = appInternals(this.plugin.app).customCss;
    if (!css) return;

    if (path === `${configDir}/appearance.json`) {
      css.requestLoadTheme?.();
    } else if (
      path.startsWith(`${configDir}/themes/`) ||
      path.startsWith(`${configDir}/snippets/`)
    ) {
      css.readCssSources?.();
    }
  }

  private async _checkConfigFiles(): Promise<void> {
    if (!this.ws.isConnected || !this.plugin.settings.autoSync || this.isSyncing) return;
    const configDir = this.plugin.app.vault.configDir;
    // Only ever probe files we've SEEN in a directory listing — never stat a
    // path blindly. The DataAdapter contract says stat() returns null for a
    // missing path, but the remote-fs "web" build (served over HTTP) instead
    // returns a 404: that both throws (aborting this poll) and floods the
    // console every 5s. Discovering targets from list() means we request only
    // files that exist, so there are no 404s and one bad file can't kill the loop.
    const targets: string[] = [];

    // Safety-net sweep (the "raw" event is the primary detector). Pick up every
    // .json sitting directly in the config dir — app.json, appearance.json,
    // hotkeys.json, community-plugins.json, and core-plugin settings like
    // daily-notes.json. Absent singletons simply won't be listed (no 404).
    for (const f of await this.storage.listConfigRootJson()) {
      if (!this.exclusionFilter?.isExcluded(f)) targets.push(f);
    }

    // Each installed plugin's data.json — but ONLY when it actually exists.
    // Most plugins have no saved settings, so blindly statting "<plugin>/data.json"
    // 404'd for the majority every poll; confirm via the folder's own listing.
    if (this.plugin.settings.syncInstalledCommunityPlugins) {
      try {
        const pluginsDir = `${configDir}/plugins`;
        const { folders } = await this.plugin.app.vault.adapter.list(pluginsDir);
        for (const folder of folders) {
          const dataPath = `${folder}/data.json`;
          if (this.exclusionFilter?.isExcluded(dataPath)) continue;
          try {
            const inner = await this.plugin.app.vault.adapter.list(folder);
            if (inner.files.some(f => f === dataPath || f.toLowerCase().endsWith("/data.json"))) {
              targets.push(dataPath);
            }
          } catch { /* plugin folder vanished mid-poll — skip */ }
        }
      } catch { /* plugins dir unreadable — skip */ }
    }

    for (const path of targets) {
      try {
        const stat = await this.plugin.app.vault.adapter.stat(path);
        if (stat) await this._sendFileEvent({ path } as TAbstractFile, false, { trigger: "config-poll" });
      } catch { /* adapter hiccup / file removed mid-poll — skip, keep polling */ }
    }
    this.xNotify.updatePendingCount(Object.keys(this.unsentSessionEvents).length);
  }

  private _waitForResponse<T extends ServerMsg>(type: T["type"]): Promise<T> {
    return new Promise((resolve) => {
      const check = (msg: ServerMsg): boolean => {
        if (msg.type !== type) return false;
        resolve(msg as T);
        return true;
      };
      this.responseListeners.push(check);
    });
  }

  /**
   * Directly re-uploads every active file with E2EE encryption, bypassing the
   * sync protocol's pendingUploads / sync_done machinery.
   *
   * Why bypass sync? The server sends all file_event_result messages at once.
   * If the WS drops mid-upload, the new session resets pendingUploads and the
   * remaining files are silently skipped.  Here the CLIENT drives the queue
   * sequentially so a disconnect shows progress and can be resumed.
   */
  // True for the duration of the very first sync on a brand-new device
  // (no prior metadata).  Config/settings files are withheld from upload
  // until sync_done so the server's authoritative settings come down first.
  private _isFirstSync = false;

  private _reEncrypting = false;

  async triggerReEncrypt(): Promise<void> {
    if (this._reEncrypting) return;
    if (!this.ws.isConnected) {
      this.xNotify.showNotification(STATUS_WARN, "Re-encrypt: connect to server first");
      return;
    }

    this._reEncrypting = true;
    this._e2eeKey = null;
    this._e2eeKeyPassword = "";

    try {
      await this.storage.bumpAllMtimesForReEncrypt();
      await this.storage.computeTree();

      const paths = Object.entries(this.storage.tree)
        .filter(([, e]) => e.fileType === "file" && e.action === "active")
        .map(([p]) => p);

      if (paths.length === 0) {
        this.xNotify.showNotification("#4caf50", "Re-encrypt: vault is empty");
        return;
      }

      this.plugin.log(`[ReEncrypt] Starting — ${paths.length} files to re-upload`);
      this.xNotify.notifyStatus(NotifyType.SYNCING);

      let done = 0;
      for (const path of paths) {
        if (!this.ws.isConnected) {
          this.xNotify.showNotification(STATUS_WARN,
            `Re-encrypt paused — disconnected after ${done}/${paths.length} files. Press button again to resume.`);
          return;
        }
        try {
          await this._uploadFile(path, "manual");
          done++;
          if (done % 25 === 0 || done === paths.length) {
            this.plugin.log(`[ReEncrypt] ${done}/${paths.length} files done`);
          }
        } catch (e) {
          this.plugin.log(`[ReEncrypt] Error on ${path}: ${Utils.errorMessage(e)}`);
        }
      }

      await this.storage.flushMetadata();
      this.plugin.log(`[ReEncrypt] Complete — ${done}/${paths.length} files re-encrypted`);
      this.xNotify.showNotification("#4caf50", `Re-encryption complete (${done}/${paths.length} files)`);
      this.xNotify.notifyStatus(NotifyType.CONNECTED);
    } finally {
      this._reEncrypting = false;
      this.storage.tree = {};
    }
  }

  async listVersionHistory(path: string): Promise<FileHistoryResponseMsg> {
    this.ws.send({ type: "file_history", path });
    return this._waitForResponse("file_history_response");
  }

  async downloadVersion(path: string, mtime?: number): Promise<FileDataResponseMsg> {
    this.ws.send({ type: "file_data", mode: "send", path, ...(mtime !== undefined ? { mtime } : {}) });
    return this._waitForResponse("file_data_response");
  }

  // ── Conflict management (review/resolve conflicts from inside Obsidian) ──
  // Mirror the dashboard Conflicts panel over WebSocket; the modal drives them
  // one at a time, so _waitForResponse's first-match-by-type is sufficient.
  async listConflicts(): Promise<ConflictListResponseMsg> {
    this.ws.send({ type: "conflict_list" });
    return this._waitForResponse("conflict_list_response");
  }

  async getConflictContent(id: number): Promise<ConflictContentResponseMsg> {
    this.ws.send({ type: "conflict_content", id });
    return this._waitForResponse("conflict_content_response");
  }

  async dismissConflict(id: number): Promise<ConflictActionResponseMsg> {
    this.ws.send({ type: "conflict_resolve", id });
    return this._waitForResponse("conflict_action_response");
  }

  async restoreConflict(id: number): Promise<ConflictActionResponseMsg> {
    this.ws.send({ type: "conflict_restore", id });
    return this._waitForResponse("conflict_action_response");
  }

  /** Derive and return the current E2EE decryption key, or null if E2EE is off. */
  async getE2eeKey(): Promise<CryptoKey | null> {
    return this._getEncryptionKey();
  }

  /**
   * Push a local file to the server immediately, bypassing the debounce timer.
   * Used after a version restore so peers receive the restored content right away
   * rather than waiting for the next sync cycle.
   */
  async pushFile(path: string): Promise<void> {
    await this._sendFileEvent({ path } as TAbstractFile, true, { trigger: "manual" });
  }

  /**
   * One activity-log line. `detail` carries the size and what triggered an
   * upload ("edit", "config-change", "throttled", …) so a busy device shows
   * exactly what it is sending and why.
   */
  addActivity(direction: "up" | "down" | "delete" | "hold", path: string, detail?: string): void {
    if (direction === "hold") {
      this.activityLog.unshift(`[${new Date().toLocaleTimeString()}] ⏸ ${path}${detail ? `  (${detail})` : ""}`);
      if (this.activityLog.length > this.MAX_ACTIVITY) this.activityLog.pop();
      return;
    }
    const icon = direction === "up" ? "\u2191" : direction === "down" ? "\u2193" : "\ud83d\uddd1";
    this.activityLog.unshift(`[${new Date().toLocaleTimeString()}] ${icon} ${path}${detail ? `  (${detail})` : ""}`);
    if (this.activityLog.length > this.MAX_ACTIVITY) this.activityLog.pop();
  }

  getActivityLog(): string[] { return this.activityLog; }

  private async acquireWakeLock(): Promise<void> {
    try { if ("wakeLock" in navigator && !this.wakeLock) this.wakeLock = await navigator.wakeLock.request("screen"); } catch { /* wake lock is best-effort */ }
  }

  releaseWakeLock(): void {
    if (this.wakeLock) { this.wakeLock.release().catch(() => {}); this.wakeLock = null; }
  }
}
