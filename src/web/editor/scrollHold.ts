/**
 * Jumps to a place in a document that the URL does not express (a definition in a table row,
 * a referencing place, a search hit, a changed block). Opening a document restores and briefly
 * holds its last scroll position; an announced jump takes precedence over that.
 */

const FRESH_MS = 5000;
const announced = new Map<number, number>();
let releaseHold: (() => void) | null = null;

/** Called by whoever requests a jump, before or after the document is opened. */
export function announceJump(docId: number): void {
  announced.set(docId, Date.now());
  releaseHold?.();
}

/** True once per announced jump into `docId`; stale announcements are dropped. */
export function takeAnnouncedJump(docId: number): boolean {
  const at = announced.get(docId);
  announced.delete(docId);
  return at !== undefined && Date.now() - at < FRESH_MS;
}

/** The open document registers how to stop holding its restored scroll position. */
export function setScrollHoldRelease(release: (() => void) | null): void {
  releaseHold = release;
}
