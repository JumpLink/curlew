import { describe, expect, it } from '@gjsify/unit';

import {
  accuracyLabel,
  attachLabel,
  betterPosition,
  positionLabel,
  positionMessage,
  positionOf,
} from '../../../src/window/share-location-model.ts';

const at = (accuracy: number | null, latitude = 52.5, measuredAt: number | null = null) => ({
  latitude,
  longitude: 13.4,
  accuracy,
  measuredAt,
});

export default async () => {
  await describe('sharing the own position', async () => {
    await it('reads the portal values and refuses what is no position', async () => {
      expect(positionOf({ Latitude: 52.5, Longitude: 13.4, Accuracy: 20, Heading: -1 })).toStrictEqual(
        at(20),
      );
      expect(positionOf({ Latitude: 52.5, Longitude: 13.4, Accuracy: 0 })?.accuracy).toBeNull();
      const timed = { Latitude: 52.5, Longitude: 13.4, Accuracy: 20, Timestamp: [1_767_000_000, 5] };
      expect(positionOf(timed)?.measuredAt).toBe(1_767_000_000);
      expect(positionOf({ Latitude: 52.5 })).toBeNull();
      expect(positionOf({ Latitude: 152.5, Longitude: 13.4 })).toBeNull();
    });

    await it('keeps the better position when a coarse one follows', async () => {
      const exact = at(10);
      expect(betterPosition(null, exact)).toBe(exact);
      expect(betterPosition(exact, at(5000, 53))).toBe(exact);
      expect(betterPosition(exact, at(null, 53))).toBe(exact);
      // About as good and newer: the person may be walking.
      expect(betterPosition(exact, at(14, 53)).latitude).toBe(53);
      expect(betterPosition(at(null), at(5000, 53)).latitude).toBe(53);
      // The first answer is often the last known position, from anywhere the person was before.
      expect(betterPosition(at(10, 52.5, 1000), at(5000, 53, 2000)).latitude).toBe(53);
      expect(betterPosition(at(10, 52.5, 1000), at(5000, 53, 1030)).latitude).toBe(52.5);
    });

    await it('sends a place where the network has one and a link elsewhere', async () => {
      expect(positionMessage(at(10), true)).toBe('📍 geo:52.5,13.4');
      expect(positionMessage(at(10), false)?.startsWith('📍 https://www.openstreetmap.org/')).toBe(true);
    });

    await it('says how exact it is and what the button offers', async () => {
      expect(positionLabel(at(1))).toBe('52.50000, 13.40000');
      expect(accuracyLabel(at(0.4))).toBe('Accurate to 1 m');
      expect(accuracyLabel(at(24.6))).toBe('Accurate to 25 m');
      expect(accuracyLabel(at(3200))).toBe('Accurate to 3 km');
      expect(accuracyLabel(at(null))).toBe('Accuracy unknown');
      expect(attachLabel(true, false)).toBe('Attach a file');
      expect(attachLabel(true, true)).toBe('Attach a file or your location');
      expect(attachLabel(false, true)).toBe('Share your location');
    });
  });
};
