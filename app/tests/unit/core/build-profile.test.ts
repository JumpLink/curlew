import { describe, expect, it } from '@gjsify/unit';

import { BASE_APP_ID, appIdFor, dirNameFor, homeSubdir } from '@curlew/store';

export default async () => {
  await describe('build profile ids and directory names', async () => {
    await it('the default profile keeps the id and the curlew directory', async () => {
      expect(appIdFor('default')).toBe(BASE_APP_ID);
      expect(BASE_APP_ID).toBe('eu.jumplink.curlew');
      expect(dirNameFor('default')).toBe('curlew');
      expect(homeSubdir('/x/data')).toBe('/x/data/curlew');
    });

    await it('the development profile is <id>.Devel and curlew-devel, idempotently', async () => {
      expect(appIdFor('development')).toBe('eu.jumplink.curlew.Devel');
      expect(appIdFor('development', 'eu.jumplink.curlew.Devel')).toBe('eu.jumplink.curlew.Devel');
      expect(dirNameFor('development')).toBe('curlew-devel');
      expect(homeSubdir('/x/config', dirNameFor('development'))).toBe('/x/config/curlew-devel');
    });
  });
};
