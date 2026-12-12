/**
 * What the backend needs from a modem — the seam between the pure SMS logic and ModemManager's
 * D-Bus API. `modem.gjs.ts` implements it over GIO; tests implement it in memory.
 */

/** `MMSmsState` */
export const SmsState = { UNKNOWN: 0, STORED: 1, RECEIVING: 2, RECEIVED: 3, SENDING: 4, SENT: 5 } as const;

/** `MMSmsPduType` */
export const SmsPduType = { UNKNOWN: 0, DELIVER: 1, SUBMIT: 2, STATUS_REPORT: 3 } as const;

/** One SMS object of the modem, as its D-Bus properties describe it. */
export interface ModemSms {
  /** The D-Bus object path: the handle for `remove`. Not stable across a modem restart. */
  path: string;
  state: number;
  pduType: number;
  /** The remote party's number (or alphanumeric sender id). */
  number: string;
  text: string;
  /** Binary payload; non-empty with an empty `text` is a WAP push (an MMS notification). */
  data: Uint8Array;
  /** ISO 8601 with a short offset, as ModemManager prints it; may be empty. */
  timestamp: string;
}

export interface ModemPort {
  /** Every SMS the modem holds right now. */
  list(): Promise<ModemSms[]>;
  /** A new SMS appeared. `received` is true for one that arrived over the air. Returns an unsubscribe. */
  onAdded(listener: (sms: ModemSms) => void): () => void;
  /**
   * Hand the text to the network. Resolves once the modem reports it sent; the stored copy is deleted.
   * A rejection with `outcomeUnknown: true` means the modem never answered: the text may have gone out.
   */
  send(number: string, text: string): Promise<void>;
  /** The SIM's home country as a calling code (`+49`), or null when unknown. Absent on a port that cannot tell. */
  dialingCode?(): Promise<string | null>;
  /** Delete one SMS from the modem. */
  remove(path: string): Promise<void>;
  close(): Promise<void>;
}

/** Opens the modem, or answers null when there is none (no ModemManager, no modem, no SIM slot). */
export type ModemOpener = () => Promise<ModemPort | null>;
