import { geoUri, locationText } from '@curlew/protocol';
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
  });
};
