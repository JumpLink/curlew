import { geoUri, locationLinkText, locationText, parseLocationText } from '@curlew/protocol';
import { describe, expect, it } from '@gjsify/unit';

export default async () => {
  await describe('a shared place as text', async () => {
    await it('writes a geo URI without trailing zeros and without false precision', async () => {
      expect(geoUri(52.52, 13.405)).toBe('geo:52.52,13.405');
      expect(geoUri(-33.123456789, 100)).toBe('geo:-33.123457,100');
      expect(geoUri(0, -0.0000001)).toBe('geo:0,0');
    });

    await it('refuses what is no point on earth', async () => {
      expect(geoUri(91, 0)).toBeNull();
      expect(geoUri(0, 181)).toBeNull();
      expect(geoUri(Number.NaN, 0)).toBeNull();
      expect(geoUri('52', 13)).toBeNull();
      expect(geoUri(undefined, undefined)).toBeNull();
    });

    await it('names the place, keeps the point, and is null when it knows neither', async () => {
      const point = { latitude: 52.5, longitude: 13.4 };
      expect(locationText({ ...point, name: 'Café', address: 'Main St 1' })).toBe(
        '📍 Café, Main St 1 (geo:52.5,13.4)',
      );
      expect(locationText({ ...point, name: ' ', address: null })).toBe('📍 geo:52.5,13.4');
      expect(locationText({ name: 'Café', latitude: null, longitude: null })).toBe('📍 Café');
      expect(locationText({ latitude: null, longitude: null })).toBeNull();
    });

    await it('reads back a message that is only a place, and nothing else', async () => {
      expect(parseLocationText(locationText({ latitude: -33.5, longitude: 13.4 }) ?? '')).toStrictEqual({
        latitude: -33.5,
        longitude: 13.4,
        uri: 'geo:-33.5,13.4',
      });
      for (const text of [
        'geo:1,2',
        'Here: 📍 geo:1,2',
        '📍 geo:1,2 ok?',
        '📍 Café (geo:1,2)',
        '📍 geo:91,2',
        '',
      ]) {
        expect(parseLocationText(text)).toBeNull();
      }
    });

    await it('links a map for a network without a location message', async () => {
      expect(locationLinkText(52.5, 13.4)).toBe(
        '📍 https://www.openstreetmap.org/?mlat=52.5&mlon=13.4#map=17/52.5/13.4',
      );
      expect(locationLinkText(91, 0)).toBeNull();
    });
  });
};
