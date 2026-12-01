# Changelog

Notable changes to IonSync. Plugin releases are numbered; server and API
changes ship continuously from `main` and are listed under the release they
landed before. Earlier history is in `git log`.

## Unreleased

### Added
- Plugin: **Low-power mode** (longer upload delays, 5-minute config poll,
  paced catch-up) and **Attachment uploads on Wi-Fi only**. Debug logging
  records what triggered each upload.

### Fixed
- A plugin cache rewritten every few seconds (e.g. Similarity's 20–30 MB
  index) was re-uploaded on every write with no backpressure. The send buffer
  grew without bound, the server's keepalive dropped the socket mid-transfer,
  the device reconnected and re-downloaded its own uploads, and every other
  device received each copy — constant CPU, disk and network on the uploading
  device. Uploads now wait for the socket to drain, coalesce while one is in
  flight, and repeat uploads of the same large file are spaced (30 s over
  1 MB, 2 min over 10 MB). A notice suggests excluding a file that keeps
  getting throttled.
- Excluded-path patterns now take precedence over the config-sync rules, so
  excluding a plugin's folder works with "Installed community plugins" on.
- Files above **Max file size** are no longer hashed or uploaded.
- Server: a device whose pong is queued behind a large upload is no longer
  dropped as dead while data is still moving.
- Server: hidden/config files keep only `versionsPerFile` versions as they are
  written (they piled up until the hourly cleanup — about 100 copies of one
  cache file in 30 minutes).

### Changed
- `IONSYNC_PLUGIN_AUTOUPDATE` switch; the compose file now defaults it to off.
  A device offered a server plugin update did not sync until it had applied it
  and been restarted, which left devices that never applied it unsynced. With
  the switch off every device syncs on the build it has.
- A server whose bundled plugin build is unsigned (a self-built or the public
  image) no longer offers it to devices. Clients always refused it, so the only
  effect was a "Blocked an unsigned plugin update" warning on every connect.
  Signed builds auto-update as before.

## 2.0.13 — 2026-11-10

### Added
- **LLM API** (`packages/api`, optional `ionsync-api` service): token-protected
  REST API to search, list, read, create, edit, move and delete notes. Runs as a
  sync client, so the server stays zero-knowledge with E2EE. Tag, frontmatter and
  date filters; folder tree; outline and line-window reads; OpenAPI 3.1 spec.
- **Add a device by link or QR code.** The dashboard's Devices tab builds an
  `obsidian://ionsync-setup` link; the plugin validates it and asks for
  confirmation before pointing the vault at the server. The password is
  optional in the link and is never read back from the server.
- Prebuilt multi-arch server image on GHCR (`ghcr.io/s39n/ionsync`) and a
  pull-only `docker-compose.image.yml`.
- `IONSYNC_MAX_FILE_SIZE_MB` — configurable max file size in Docker; the
  WebSocket frame cap follows it.

### Fixed
- `docker compose up` with the default settings failed with "undefined volume
  ionsync_data"; the volume is now declared.
- Plugin writes large files in chunks on mobile, avoiding Android out-of-memory
  crashes.

### Docs
- README: correct dashboard port (3001), current conflict model, community-store
  install steps, full env-var table, and a remote-access guide.

## 2.0.12 — 2026-09-27

Faster, lighter mobile sync: quicker resume, pipelined handshake, the open note
syncs first, byte-level downloads. A stalled session restarts on resume.

## 2.0.11 — 2026-09-27

Lossless mobile background sync: edits made just before the app is backgrounded
are flushed through an authenticated beacon endpoint and confirmed on reconnect.
Replays are exactly-once and can never resurrect, duplicate or downgrade a note.

## Earlier in 2026-09 (through 2.0.10)

Reproducible plugin builds with attested releases; plugin published from the
standalone `s39n/ion-sync` repository; declarative settings; security audit
fixes (signed auto-updates, CSRF protection, per-install E2EE salt, admin
session tokens, sealed TOTP secret). See `SECURITY.md`.
