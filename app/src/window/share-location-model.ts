/** What the dialog for sharing the own position says and sends. Pure: no bus, no widget. */

import { _, fmt, locationLinkText, locationText } from '@curlew/protocol';

export interface Position {
  latitude: number;
  longitude: number;
  /** The radius the position is good for, in metres; null when the source does not say. */
  accuracy: number | null;
  /** When it was measured, in seconds since the epoch; null when the source does not say. */
  measuredAt: number | null;
}

/** The first answer often is the last known position; this much later a coarser one is worth more. */
const STALE_S = 60;

/** A position from the portal's `LocationUpdated`, or null when it holds none. */
export function positionOf(values: Readonly<Record<string, unknown>>): Position | null {
  const { Latitude: latitude, Longitude: longitude, Accuracy: accuracy, Timestamp: time } = values;
  const seconds: unknown = Array.isArray(time) ? time[0] : null;
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  if (locationText({ latitude, longitude }) === null) return null;
  return {
    latitude,
    longitude,
    accuracy: typeof accuracy === 'number' && accuracy > 0 && Number.isFinite(accuracy) ? accuracy : null,
    measuredAt: typeof seconds === 'number' && seconds > 0 ? seconds : null,
  };
}

/**
 * The better of two positions. A new one wins unless it is clearly coarser and hardly newer: a source that falls back
 * from GPS to the network must not move the point a person is about to send.
 */
export function betterPosition(known: Position | null, next: Position): Position {
  if (known === null || known.accuracy === null) return next;
  if (known.measuredAt !== null && (next.measuredAt ?? 0) - known.measuredAt > STALE_S) return next;
  if (next.accuracy === null) return known;
  return next.accuracy <= known.accuracy * 1.5 ? next : known;
}

/** The text of the message: a place where the network has one (ADR 0028), else a link to a map. */
export function positionMessage(position: Position, native: boolean): string | null {
  return native ? locationText(position) : locationLinkText(position.latitude, position.longitude);
}

export function positionLabel(position: Position): string {
  return `${position.latitude.toFixed(5)}, ${position.longitude.toFixed(5)}`;
}

export function accuracyLabel(position: Position): string {
  if (position.accuracy === null) return _('Accuracy unknown');
  if (position.accuracy >= 1000) {
    // TRANSLATORS: how exact a position is, e.g. "Accurate to 3 km".
    return fmt(_('Accurate to {distance} km'), { distance: Math.round(position.accuracy / 1000) });
  }
  // TRANSLATORS: how exact a position is, e.g. "Accurate to 20 m".
  return fmt(_('Accurate to {distance} m'), { distance: Math.max(1, Math.round(position.accuracy)) });
}

/** The label of the attach button for what this chat can take. */
export function attachLabel(files: boolean, location: boolean): string {
  if (files && location) return _('Attach a file or your location');
  return location ? _('Share your location') : _('Attach a file');
}
