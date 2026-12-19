/**
 * Barrel of the SMS backend. Re-exports only — no implementation.
 *
 * `modem.gjs.ts` (the only file with `gi://`) is NOT re-exported: the backend loads it on first
 * use, so importing this package on a host without GIO costs nothing.
 */

export * from './manifest.ts';
export * from './port.ts';
export * from './map.ts';
export * from './number.ts';
export * from './parts.ts';
export * from './references.ts';
export * from './send.ts';
export * from './session.ts';
export * from './backend.ts';
