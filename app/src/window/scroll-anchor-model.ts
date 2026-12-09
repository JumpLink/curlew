/**
 * The pure half of keeping the message view anchored when its height changes (#558): the on-screen
 * keyboard shrinks the window, and the last message must stay directly above the composer.
 */

/** How close to the end still counts as "at the end", in pixels. */
export const AT_END_SLACK = 8;

/** The numbers of a scrolled window's vertical adjustment. */
export interface ScrollGeometry {
  value: number;
  upper: number;
  pageSize: number;
}

/** True when the visible page reaches the end of the content. */
export function isAtEnd(g: ScrollGeometry): boolean {
  return g.value + g.pageSize >= g.upper - AT_END_SLACK;
}

/**
 * Where the adjustment should sit after its page size changed. A person who was at the end stays
 * at the end, so a shrinking window keeps the last message visible; anyone else keeps the same
 * offset from the top, so growing the window moves nothing. The result never leaves the content.
 */
export function anchoredValue(wasAtEnd: boolean, after: ScrollGeometry): number {
  const max = Math.max(0, after.upper - after.pageSize);
  if (wasAtEnd) return max;
  return Math.min(Math.max(0, after.value), max);
}
