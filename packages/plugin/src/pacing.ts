/**
 * Upload pacing rules, kept free of Obsidian imports so they can be tested
 * (packages/server/test/pacing.test.ts runs them under node).
 */

/** Files below this size are never held back by the repeat-upload gap. */
export const CHURN_MIN_BYTES = 1024 * 1024;
/** At or above this size, the longer gap applies. */
export const CHURN_LARGE_BYTES = 10 * 1024 * 1024;
export const CHURN_GAP_MS = 30_000;
export const CHURN_GAP_LARGE_MS = 120_000;
/** Low-power mode multiplies the gap by this. */
export const LOW_POWER_CHURN_FACTOR = 4;

/**
 * Minimum time between two uploads of the same file, given the size of its
 * previous upload. 0 = no gap (notes and small config files).
 */
export function repeatUploadGapMs(lastSize: number, lowPower: boolean): number {
  if (lastSize < CHURN_MIN_BYTES) return 0;
  const gap = lastSize >= CHURN_LARGE_BYTES ? CHURN_GAP_LARGE_MS : CHURN_GAP_MS;
  return lowPower ? gap * LOW_POWER_CHURN_FACTOR : gap;
}

/** How long an upload must still wait (0 = go now). */
export function repeatUploadWaitMs(
  last: { t: number; size: number } | undefined,
  now: number,
  lowPower: boolean,
): number {
  if (!last) return 0;
  const gap = repeatUploadGapMs(last.size, lowPower);
  return gap === 0 ? 0 : Math.max(0, last.t + gap - now);
}

/** "23.1 MB", "412 KB", "80 B". */
export function fmtBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}
