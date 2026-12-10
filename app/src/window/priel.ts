/**
 * `window/priel.ts` — the one seam to Priel, the touch-widget library (swipe actions, pull to
 * refresh, the context menu on a row).
 *
 * Optional at runtime, never at build time: Priel is a native library with a typelib, and where it
 * is not installed (Windows, macOS, a package without it) `gi://Priel` does not resolve and the
 * window behaves as before. So the import is dynamic and lives only here; the rest of the window
 * sees a `PrielKit` or `null`. The kit lists only the members Curlew calls, so `gjsify tsc` passes
 * with or without Priel's generated types.
 *
 * `CURLEW_PRIEL=0` (or `false`) turns Priel off even where it is installed.
 *
 * Reminder and Lotsman carry the same seam; a shared package replaces the three copies.
 */

import type Gio from 'gi://Gio?version=2.0';
import type GLib from 'gi://GLib?version=2.0';
import type Gtk from 'gi://Gtk?version=4.0';

export type PrielSwipeRole = 'accent' | 'destructive' | 'success' | 'warning';

/** One side of a swipe: what it says, shows, and which `GAction` it activates with which target. */
export interface PrielSwipeSpec {
  readonly title: string;
  readonly iconName: string;
  /** An action name such as `row.archive`, found up the widget tree from the bin. */
  readonly actionName: string;
  readonly target: GLib.Variant;
  readonly role: PrielSwipeRole;
}

/** The two sides of a swipe bin; a side without a spec does not open, and its touch scrolls. */
export interface PrielSwipeSides {
  readonly start: PrielSwipeSpec | null;
  readonly end: PrielSwipeSpec | null;
}

export interface PrielRefreshView extends Gtk.Widget {
  child: Gtk.Widget | null;
  refreshing: boolean;
  /** Typed as the library's own `connect` cannot be: Priel's signal is not in the GTK signal map. */
  onRefreshRequested(handler: () => void): number;
}

/** A row's context menu: secondary click, long press, Menu key and Shift+F10 open the same menu. */
export interface PrielContextBin extends Gtk.Widget {
  child: Gtk.Widget | null;
  menuModel: Gio.MenuModel | null;
  popup(): void;
  popdown(): void;
  /** Runs before every opening, from every input; set the menu for this row here. */
  onSetupMenu(handler: () => void): number;
}

/** Moves the bottom bar with the on-screen keyboard where the shell says how the keys move. */
export interface PrielKeyboardInsetHandle {
  bottomWidget: Gtk.Widget | null;
  scroller: Gtk.Widget | null;
}

export interface PrielKit {
  /** One helper per window; keep the returned handle alive for the window's life. */
  readonly newKeyboardInset:
    | ((window: Gtk.Window, bottom: Gtk.Widget, scroller: Gtk.Widget) => PrielKeyboardInsetHandle)
    | null;
  readonly newSwipeBin: ((child: Gtk.Widget, sides: PrielSwipeSides) => Gtk.Widget) | null;
  readonly newRefreshView: ((child: Gtk.Widget) => PrielRefreshView) | null;
  readonly newContextBin: ((child: Gtk.Widget, menu: Gio.MenuModel) => PrielContextBin) | null;
}

/** The namespace as `import('gi://Priel')` returns it, reduced to what `kitOf` needs. */
export interface PrielNamespace {
  RefreshView?: new (properties?: Record<string, unknown>) => PrielRefreshView;
  SwipeBin?: new (properties?: Record<string, unknown>) => Gtk.Widget;
  SwipeAction?: new (properties?: Record<string, unknown>) => object;
  SwipeRole?: Readonly<Record<'ACCENT' | 'DESTRUCTIVE' | 'SUCCESS' | 'WARNING', number>>;
  ContextBin?: new (properties?: Record<string, unknown>) => PrielContextBin;
  KeyboardInset?: new (properties?: Record<string, unknown>) => PrielKeyboardInsetHandle;
}

/** `PrielSwipeRole`'s values in C order, for a namespace whose enum GJS did not expose. */
const SWIPE_ROLES: readonly PrielSwipeRole[] = ['accent', 'destructive', 'success', 'warning'];

function swipeBinOf(namespace: PrielNamespace): PrielKit['newSwipeBin'] {
  const { SwipeBin, SwipeAction, SwipeRole } = namespace;
  if (!SwipeBin || !SwipeAction) return null;
  const roleOf = (role: PrielSwipeRole): number =>
    SwipeRole?.[role.toUpperCase() as keyof typeof SwipeRole] ?? SWIPE_ROLES.indexOf(role);
  const actionOf = (spec: PrielSwipeSpec | null): object | null =>
    spec &&
    new SwipeAction({
      title: spec.title,
      iconName: spec.iconName,
      actionName: spec.actionName,
      actionTarget: spec.target,
      role: roleOf(spec.role),
    });
  return (child, sides) =>
    new SwipeBin({ child, startAction: actionOf(sides.start), endAction: actionOf(sides.end) });
}

function refreshViewOf(namespace: PrielNamespace): PrielKit['newRefreshView'] {
  const { RefreshView } = namespace;
  if (!RefreshView) return null;
  return (child) => {
    const view = new RefreshView({ child, vexpand: true });
    view.onRefreshRequested = (handler) =>
      (view as unknown as { connect(signal: string, handler: () => void): number }).connect(
        'refresh-requested',
        handler,
      );
    return view;
  };
}

function contextBinOf(namespace: PrielNamespace): PrielKit['newContextBin'] {
  const { ContextBin } = namespace;
  if (!ContextBin) return null;
  return (child, menu) => {
    const bin = new ContextBin({ child, menuModel: menu });
    bin.onSetupMenu = (handler) =>
      (bin as unknown as { connect(signal: string, handler: () => void): number }).connect(
        'setup-menu',
        handler,
      );
    return bin;
  };
}

function keyboardInsetOf(namespace: PrielNamespace): PrielKit['newKeyboardInset'] {
  const { KeyboardInset } = namespace;
  if (!KeyboardInset) return null;
  return (window, bottom, scroller) => new KeyboardInset({ window, bottomWidget: bottom, scroller });
}

export function kitOf(namespace: PrielNamespace): PrielKit {
  return {
    newKeyboardInset: keyboardInsetOf(namespace),
    newSwipeBin: swipeBinOf(namespace),
    newRefreshView: refreshViewOf(namespace),
    newContextBin: contextBinOf(namespace),
  };
}

/**
 * Synchronous on purpose: a dynamic `import()` would make the window bundle's entry await, and a
 * main loop run from inside a promise job never drains microtasks (ADR 0087). The legacy `imports.gi`
 * route also keeps `gjsify ship` from listing Priel as a hard runtime dependency.
 */
function importPriel(): PrielNamespace {
  const gi = (globalThis as unknown as { imports: { gi: { versions: Record<string, string> } } }).imports.gi;
  gi.versions.Priel = '0';
  return (gi as unknown as Record<string, PrielNamespace>).Priel as PrielNamespace;
}

export interface PrielDeps {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly importNamespace: () => PrielNamespace;
}

export interface PrielResult {
  readonly kit: PrielKit | null;
  /** One line for the log: present, or why not. */
  readonly note: string;
}

function realDeps(): PrielDeps {
  return {
    env: process.env,
    importNamespace: importPriel,
  };
}

/** Try Priel once. Never throws: absent, half installed or the wrong architecture is `kit: null`. */
export function loadPriel(deps: PrielDeps = realDeps()): PrielResult {
  const switchValue = deps.env.CURLEW_PRIEL?.trim().toLowerCase();
  if (switchValue === '0' || switchValue === 'false') return { kit: null, note: 'priel: off (CURLEW_PRIEL)' };
  try {
    return { kit: kitOf(deps.importNamespace()), note: 'priel: present' };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { kit: null, note: `priel: absent (${reason.split('\n')[0]})` };
  }
}

let current: PrielKit | null = null;

/** Set once at start-up, before the first window; the views read it with {@link prielKit}. */
export function usePriel(kit: PrielKit | null): void {
  current = kit;
}

/** The loaded kit, or `null` when the window runs without Priel. */
export function prielKit(): PrielKit | null {
  return current;
}
