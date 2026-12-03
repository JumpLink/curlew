/**
 * Barrel of the Signal backend. Re-exports only — no implementation.
 *
 * Nothing here loads libsignal: every module that needs it receives it as a `SignalLib`.
 */

export * from './manifest.ts';
export * from './lib.ts';
export * from './constants.ts';
export * from './proto.ts';
export * from './schema.ts';
export * from './crypto.ts';
export * from './guard.ts';
export * from './link-url.ts';
export * from './protocol-store.ts';
export * from './keys.ts';
export * from './accounts.ts';
export * from './journal.ts';
export * from './decrypt.ts';
export * from './groups.ts';
export * from './group-send.ts';
export * from './map.ts';
export * from './attachments.ts';
export * from './contacts.ts';
export * from './receiver.ts';
export * from './provisioning.ts';
export * from './net.ts';
export * from './send.ts';
export * from './upload.ts';
export * from './link.ts';
export * from './backend.ts';
