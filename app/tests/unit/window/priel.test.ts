import { describe, expect, it } from '@gjsify/unit';

import { kitOf, loadPriel, prielKit, usePriel, type PrielNamespace } from '../../../src/window/priel.ts';

const full: PrielNamespace = {
  RefreshView: class {} as unknown as PrielNamespace['RefreshView'],
  SwipeBin: class {} as unknown as PrielNamespace['SwipeBin'],
  SwipeAction: class {} as unknown as PrielNamespace['SwipeAction'],
  ContextBin: class {} as unknown as PrielNamespace['ContextBin'],
};

export default async () => {
  await describe('priel seam', async () => {
    await it('offers each widget the namespace has', async () => {
      const kit = kitOf(full);
      expect(kit.newSwipeBin).toBeDefined();
      expect(kit.newRefreshView).toBeDefined();
      expect(kit.newContextBin).toBeDefined();
    });

    await it("wires the context bin's setup-menu signal to onSetupMenu", async () => {
      const seen: string[] = [];
      class FakeBin {
        connect(signal: string, _handler: () => void): number {
          seen.push(signal);
          return 7;
        }
      }
      const kit = kitOf({ ContextBin: FakeBin as unknown as PrielNamespace['ContextBin'] });
      const bin = kit.newContextBin!({} as never, {} as never);
      expect(bin.onSetupMenu(() => {})).toBe(7);
      expect(seen[0]).toBe('setup-menu');
    });

    await it('hands the window, bottom bar and scroller to the keyboard inset', async () => {
      let seen: Record<string, unknown> = {};
      class FakeInset {
        constructor(properties: Record<string, unknown>) {
          seen = properties;
        }
      }
      const kit = kitOf({ KeyboardInset: FakeInset as unknown as PrielNamespace['KeyboardInset'] });
      kit.newKeyboardInset!('w' as never, 'b' as never, 's' as never);
      expect(seen.window).toBe('w');
      expect(seen.bottomWidget).toBe('b');
      expect(seen.scroller).toBe('s');
      expect(kitOf({}).newKeyboardInset).toBeNull();
    });

    await it('leaves out a widget the library lacks', async () => {
      const kit = kitOf({});
      expect(kit.newSwipeBin).toBeNull();
      expect(kit.newRefreshView).toBeNull();
      expect(kit.newContextBin).toBeNull();
    });

    await it('is off with CURLEW_PRIEL=0, even when installed', async () => {
      let imported = false;
      const result = loadPriel({
        env: { CURLEW_PRIEL: '0' },
        importNamespace: () => ((imported = true), full),
      });
      expect(result.kit).toBeNull();
      expect(imported).toBe(false);
    });

    await it('reports why it is absent and never throws', async () => {
      const result = loadPriel({
        env: {},
        importNamespace: () => {
          throw new Error('Typelib file for namespace Priel not found\nmore');
        },
      });
      expect(result.kit).toBeNull();
      expect(result.note).toBe('priel: absent (Typelib file for namespace Priel not found)');
    });

    await it('hands the loaded kit to the views', async () => {
      const result = loadPriel({ env: {}, importNamespace: () => full });
      usePriel(result.kit);
      expect(prielKit()).toBe(result.kit);
      usePriel(null);
      expect(prielKit()).toBeNull();
    });
  });
};
