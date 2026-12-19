/**
 * What the backend needs from a modem — the seam between the pure SMS logic and ModemManager's
 * D-Bus API. `modem.gjs.ts` implements it over GIO; tests implement it in memory.
 */

import { _ } from '@curlew/protocol';

/** `MMModemState`, the values that keep a modem from carrying texts. */
export const ModemState = { FAILED: -1, UNKNOWN: 0, INITIALIZING: 1, LOCKED: 2, DISABLED: 3, DISABLING: 4 } as const;

/** `MMModemStateFailedReason` */
export const ModemFailedReason = { NONE: 0, UNKNOWN: 1, SIM_MISSING: 2, SIM_ERROR: 3, ESIM_WITHOUT_PROFILES: 5 } as const;

/**
 * A modem is there but cannot carry texts right now: no SIM, a locked SIM, still starting. It is
 * still this device's modem, so the account stays and says why; its message is that reason.
 */
export class ModemUnusableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModemUnusableError';
  }
}

/** Why a modem in `state` (with `failedReason`) has no messaging, in words for the account row. */
export function unusableReason(state: number, failedReason: number): string {
  if (state === ModemState.FAILED) {
    switch (failedReason) {
      case ModemFailedReason.SIM_MISSING:
        return _('No SIM card in the modem');
      case ModemFailedReason.SIM_ERROR:
        return _('The SIM card cannot be read');
      case ModemFailedReason.ESIM_WITHOUT_PROFILES:
        return _('The eSIM has no profile');
      default:
        return _('The modem failed to start');
    }
  }
  if (state === ModemState.LOCKED) return _('The SIM card is locked with a PIN');
  if (state === ModemState.DISABLED || state === ModemState.DISABLING) return _('The modem is switched off');
  return _('The modem is still starting');
}

/** `MMSmsState` */
export const SmsState = { UNKNOWN: 0, STORED: 1, RECEIVING: 2, RECEIVED: 3, SENDING: 4, SENT: 5 } as const;

/**
 * `MMSmsDeliveryState` (3GPP TS 23.040 §9.2.3.15), as ranges: 0x00–0x1F the text was delivered,
 * 0x20–0x3F the network is still trying, 0x40–0x7F it gave up. Above that ModemManager has
 * `UNKNOWN` (0x100) and the CDMA codes, which say nothing final here.
 */
export function deliveryOutcome(state: number): 'delivered' | 'failed' | 'pending' {
  if (state >= 0 && state < 0x20) return 'delivered';
  if (state >= 0x40 && state < 0x80) return 'failed';
  return 'pending';
}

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
  /**
   * TP-MR: on a status report, the reference of the sent text it is about. Absent on a port that
   * does not read it.
   */
  messageReference?: number;
  /** `MMSmsDeliveryState`, on a status report. Absent on a port that does not read it. */
  deliveryState?: number;
}

export interface ModemPort {
  /** Every SMS the modem holds right now. */
  list(): Promise<ModemSms[]>;
  /**
   * An SMS arrived over the air — and once more when a text first seen in parts (`RECEIVING`) is
   * complete, since the modem announces only its first part. Returns an unsubscribe.
   */
  onAdded(listener: (sms: ModemSms) => void): () => void;
  /**
   * Hand the text to the network, asking for a delivery report. Resolves once the modem reports
   * it sent, with the message reference (TP-MR) the report will carry, or null when the modem
   * gave none; the stored copy is deleted. A rejection with `outcomeUnknown: true` means the
   * modem never answered: the text may have gone out.
   */
  send(number: string, text: string): Promise<number | null>;
  /** The SIM's home country as a calling code (`+49`), or null when unknown. Absent on a port that cannot tell. */
  dialingCode?(): Promise<string | null>;
  /** Delete one SMS from the modem. */
  remove(path: string): Promise<void>;
  /**
   * The modem went away: ModemManager re-probed it (after a SIM change, a firmware crash, a
   * suspend) or stopped. Called at most once. Returns an unsubscribe. Absent on a port that cannot tell.
   */
  onGone?(listener: () => void): () => void;
  close(): Promise<void>;
}

/**
 * Opens the modem, or answers null when there is none (no ModemManager, no modem). Rejects with
 * `ModemUnusableError` when a modem is there but cannot carry texts.
 */
export type ModemOpener = () => Promise<ModemPort | null>;

/**
 * Resolves on the first change that may make a modem usable: one appeared, its state changed,
 * ModemManager (re)started. Stops watching when `signal` aborts (and then never resolves).
 */
export type ModemWatcher = (signal: AbortSignal) => Promise<void>;
