/**
 * Keepalive decision for one WebSocket at a ping sweep.
 *
 * A peer that didn't answer the last ping is normally dead. But a pong can be
 * stuck behind a large frame: a phone or laptop uploading a 23 MB file over a
 * 5 Mbps link needs ~40 s for that one frame, and its pong only goes out after
 * it. Dropping such a socket mid-transfer threw the upload away and forced a
 * reconnect, which then re-sent it — observed as a reconnect every minute and
 * steady multi-Mbps traffic from one device.
 *
 * So a peer also counts as alive when the connection visibly moved data since
 * the previous sweep: bytes arrived from it, or a meaningful amount of what we
 * queued for it left the process (a dead peer stops ACKing, the kernel buffer
 * fills and that stalls within a sweep or two). Our own ping frames are a few
 * bytes, far under the threshold, so they can't keep a dead socket open.
 */

export interface TransferCounters {
  /** Bytes received from the peer so far (net.Socket.bytesRead). */
  read: number;
  /** Bytes handed to the kernel for the peer (bytesWritten − writableLength). */
  sent: number;
}

/** Outgoing progress below this per sweep doesn't count as activity. */
export const MIN_SENT_PROGRESS = 64 * 1024;

export function keepaliveVerdict(
  pongSinceLastPing: boolean,
  prev: TransferCounters | undefined,
  now: TransferCounters | undefined,
): "alive" | "dead" {
  if (pongSinceLastPing) return "alive";
  if (!prev || !now) return "dead";
  if (now.read > prev.read) return "alive";
  if (now.sent - prev.sent >= MIN_SENT_PROGRESS) return "alive";
  return "dead";
}

/** Snapshot a socket's transfer counters. */
export function transferCounters(sock: { bytesRead: number; bytesWritten: number; writableLength: number } | undefined): TransferCounters | undefined {
  if (!sock) return undefined;
  return { read: sock.bytesRead, sent: Math.max(0, sock.bytesWritten - sock.writableLength) };
}
