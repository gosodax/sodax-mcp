/**
 * What track and cancel take from the product whose intent they follow: a swap and a vault deposit or withdraw differ
 * only in these things. Anything else that differs is data on the record (`IntentRecord`), never a callback here.
 */

import type { ActionError, Product } from "../errors.js";
import type { Records } from "../recordStore.js";
import type { CancelStep, Source } from "../sources/types.js";
import type { IntentRecord } from "./records.js";

export interface IntentFlow {
  /** The toolset whose tools follow it: what errors are worded for and alerts name. */
  product: Product;
  /** Its own store, so one product's quoteId is never found by another's tools. */
  records: Records<IntentRecord>;
  /** The API its lifecycle routes sit under: /deadline, /submit-tx, /submit-tx/status, /intents/packet, /intents/submit. */
  base: string;
  /** The cancel the user's wallet signs for the record's intent, checked before it is handed out. */
  cancelStep(source: Source, record: IntentRecord): Promise<CancelStep>;
  /**
   * Why a cancel isn't served for this record, if it isn't: track then offers none, and cancel refuses one, built or
   * already sent, before anything. Always served, when absent.
   */
  cancelRefusal?(source: Source, record: IntentRecord): ActionError | undefined;
}
