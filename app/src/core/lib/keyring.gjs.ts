// Installs the driver for the own mail accounts' passwords (ADR 0011, addendum 2026-11-23):
// libsecret on Linux, the Keychain on macOS, the Credential Manager on Windows. It is the app
// entries' job and not the @curlew/imap entry's: a test that reaches the keyring without installing
// a driver would otherwise block on the session bus. Every bundle carries its own copy of
// `@gjsify/secret-store`, so the CLI entry and the window entry both import this file.
import '@gjsify/secret-store/desktop';
