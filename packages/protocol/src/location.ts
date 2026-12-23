/**
 * A place somebody shared, as the text of its message. Every network sends it in a form of its own;
 * stored as text it is found by search, shown in the list and in a notification, and read by an agent.
 * The `geo:` URI (RFC 5870) is what the window turns into a link to the maps app. No translated word
 * goes in here, because the index keeps the text.
 */

export interface SharedPlace {
  latitude: unknown;
  longitude: unknown;
  /** What the place is called and where it is, when the network says so. */
  name?: string | null;
  address?: string | null;
}

/** `geo:52.52,13.405`, or null when the numbers are no point on earth. Six decimals are about 10 cm. */
export function geoUri(latitude: unknown, longitude: unknown): string | null {
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null;
  // Written so that NaN fails too.
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return null;
  const short = (degrees: number): string => {
    const fixed = degrees.toFixed(6).replace(/\.?0+$/, '');
    return fixed === '-0' ? '0' : fixed;
  };
  return `geo:${short(latitude)},${short(longitude)}`;
}

/** `📍 Name, address (geo:…)`, with what is known; null when nothing is. */
export function locationText(place: SharedPlace): string | null {
  const words = [place.name, place.address]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(', ');
  const geo = geoUri(place.latitude, place.longitude);
  if (words) return geo ? `📍 ${words} (${geo})` : `📍 ${words}`;
  return geo && `📍 ${geo}`;
}

/**
 * The point of a message that is nothing but a place, as `locationText` writes it without a name. A
 * network with a location message of its own sends that instead of the text, so a place needs no field
 * of its own on the way from the window through the daemon to the network.
 */
export function parseLocationText(text: string): { latitude: number; longitude: number; uri: string } | null {
  const [, uri, latitude, longitude] = /^📍 (geo:(-?\d{1,2}(?:\.\d+)?),(-?\d{1,3}(?:\.\d+)?))$/u.exec(text.trim()) ?? [];
  if (uri === undefined || geoUri(Number(latitude), Number(longitude)) === null) return null;
  return { latitude: Number(latitude), longitude: Number(longitude), uri };
}

/** The same place for a network without a location message: a link everyone can open. */
export function locationLinkText(latitude: number, longitude: number): string | null {
  const point = geoUri(latitude, longitude)?.slice('geo:'.length).split(',');
  if (!point) return null;
  const [lat, lon] = point;
  return `📍 https://www.openstreetmap.org/?mlat=${lat}&mlon=${lon}#map=17/${lat}/${lon}`;
}
