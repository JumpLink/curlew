/**
 * The build profile (`gjsify build --profile development`, or `GJSIFY_PROFILE=development`) as curlew
 * needs it: which app id and which directory name this build owns. Pure and free of `gi://`.
 *
 * A mirror of `@gjsify/adwaita-app`'s `profile.ts` on purpose: that barrel imports `gi://`, which
 * a platform-free store package must not. Both read the same CLI define.
 */

declare const __GJSIFY_PROFILE__: string | undefined;
declare const __GJSIFY_APP_VERSION__: string | undefined;

export type BuildProfile = 'default' | 'development';

/** The id the default profile ships under (lower-case, as the desktop file and Flatpak have it). */
export const BASE_APP_ID = 'eu.jumplink.curlew';

/** The directory name the default profile owns under XDG data, config and cache. */
export const BASE_DIR_NAME = 'curlew';

/** The profile this build was made for. A plain `tsc` or test run has no define: `default`. */
export const buildProfile: BuildProfile =
  typeof __GJSIFY_PROFILE__ !== 'undefined' && __GJSIFY_PROFILE__ === 'development' ? 'development' : 'default';

/** The version the CLI derived (git describe under development), if this is a CLI build. */
export const builtVersion: string | undefined =
  typeof __GJSIFY_APP_VERSION__ === 'undefined' ? undefined : __GJSIFY_APP_VERSION__;

/** `<id>.Devel` under development, `id` itself otherwise. */
export function appIdFor(profile: BuildProfile, id: string = BASE_APP_ID): string {
  return profile === 'development' && !id.endsWith('.Devel') ? `${id}.Devel` : id;
}

/** `curlew-devel` under development, `curlew` otherwise. Shared only on request ({@link usesLiveData}). */
export function dirNameFor(profile: BuildProfile): string {
  return profile === 'development' ? `${BASE_DIR_NAME}-devel` : BASE_DIR_NAME;
}

/**
 * Whether a development build works on the person's real accounts (`CURLEW_LIVE_DATA=1`): the
 * directories AND the daemon of the default profile. Always both: real sessions without the running
 * daemon would open a second connection per account. The app id stays `.Devel`, so both windows can
 * run side by side. Opt-in, so a plain dev build never touches real data; the default profile
 * ignores it.
 */
export function usesLiveData(profile: BuildProfile, env: Record<string, string | undefined>): boolean {
  return profile === 'development' && env.CURLEW_LIVE_DATA?.trim() === '1';
}

export const LIVE_DATA_NOW = usesLiveData(buildProfile, globalThis.process?.env ?? {});

/** The profile whose directories and daemon this process uses; `buildProfile` unless on live data. */
export const dataProfile: BuildProfile = LIVE_DATA_NOW ? 'default' : buildProfile;

export const APP_ID_NOW = appIdFor(buildProfile);
/** The id the daemon's bus name, path and interface hang off. */
export const DAEMON_APP_ID_NOW = appIdFor(dataProfile);
export const DIR_NAME_NOW = dirNameFor(dataProfile);
