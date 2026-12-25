/**
 * What tells a waiting pull sync that it is worth trying now: the device woke up, the network came
 * back, the keyring was unlocked. The interval timer alone counts only the time the device is awake,
 * so a phone that slept all night fetched its mail up to 15 minutes after it woke.
 *
 * Whether a nudge leads to a sync is the ticker's decision (`pull-sync.ts`), not made here.
 */

import type GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';

import { followKeyringLock } from './keyring-lock.ts';

export type SyncNudge = 'woke up' | 'network is back' | 'keyring unlocked';

/** Start listening; returns what ends it. */
export type SyncNudgeSource = (nudge: (reason: SyncNudge) => void) => () => void;

/**
 * The desktop's sources. Each one is optional: a sandbox has no logind, Windows no session bus, and
 * without any of them the interval still runs.
 */
export const gioSyncNudges: SyncNudgeSource = (nudge) => {
  const stops: Array<() => void> = [];
  const attempt = (start: () => () => void): void => {
    try {
      stops.push(start());
    } catch {
      // This source does not exist here.
    }
  };

  let online = (): boolean => true;
  attempt(() => {
    const monitor = Gio.NetworkMonitor.get_default();
    online = () => monitor.get_network_available();
    const id = monitor.connect('network-changed', () => {
      // Also from one network to another: a sync that failed on the first is tried on the second.
      if (online()) nudge('network is back');
    });
    return () => monitor.disconnect(id);
  });
  attempt(() => {
    const system = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
    const id = system.signal_subscribe(
      'org.freedesktop.login1',
      'org.freedesktop.login1.Manager',
      'PrepareForSleep',
      '/org/freedesktop/login1',
      null,
      Gio.DBusSignalFlags.NONE,
      ((_c: unknown, _s: unknown, _p: unknown, _i: unknown, _n: unknown, params: GLib.Variant) => {
        const [sleeping] = params.recursiveUnpack() as [boolean];
        // Awake but not online yet: the network's own signal follows.
        if (!sleeping && online()) nudge('woke up');
      }) as unknown as Parameters<Gio.DBusConnection['signal_subscribe']>[6],
    );
    return () => system.signal_unsubscribe(id);
  });
  attempt(() => {
    let wasLocked = false;
    const lock = followKeyringLock((locked) => {
      if (wasLocked && locked === false) nudge('keyring unlocked');
      wasLocked = locked === true;
    });
    return () => lock.stop();
  });

  return () => {
    for (const stop of stops.splice(0)) stop();
  };
};
