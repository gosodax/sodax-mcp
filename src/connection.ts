/**
 * What an HTTP connection gets, read from its request once: the caller's API key, partner fee and toolsets.
 */

import type { Request, Response } from "express";
import { type KeyCheck, type KeyChecker, type KeyRefusal, checkApiKey } from "./services/apiKeyVerification.js";
import { noteKeyCheck, noteRefusal } from "./services/httpGuards.js";
import { logger } from "./services/logger.js";
import { partnerFeeFromRequest } from "./services/partnerFee.js";
import {
  ConnectionError,
  KEYED_TOOLSETS,
  type KeyRefusals,
  type KeyedToolset,
  TOOLSET_SCOPES,
  type ToolSelection,
  apiKeyStatus,
  keyRefusalError,
  parseProfile,
  profileFromRequest,
  selectToolsets,
} from "./services/profiles.js";
import { type RequestContext, parseApiKey } from "./services/requestContext.js";

/** The SODAX API key a client sent, forwarded on its data API and solver calls. Absent → keyless. */
export function callerApiKey(req: Request): string | undefined {
  return parseApiKey(req.get("x-api-key"));
}

/**
 * The keyset's verdict on a SODAX key for each keyed toolset, against that toolset's scopes, and why `enforce` refuses
 * each (`monitor` only records); none without a key or a key check. `recorded`'s verdict goes on the request's record.
 */
function checkKey(
  res: Response,
  apiKey: string | undefined,
  keyChecker: KeyChecker | undefined,
  recorded: KeyedToolset,
): { check?: KeyCheck; refused?: KeyRefusals } {
  if (!apiKey || !keyChecker) return {};
  const refused: KeyRefusals = {};
  let check: KeyCheck | undefined;
  for (const toolset of KEYED_TOOLSETS) {
    const verdict = checkApiKey(keyChecker.keyset, apiKey, TOOLSET_SCOPES[toolset]);
    if (toolset === recorded) check = verdict;
    if (keyChecker.mode === "enforce" && verdict.outcome !== "ok") refused[toolset] = verdict.outcome as KeyRefusal;
  }
  if (check) noteKeyCheck(res, check);
  return { check, refused };
}

function refuse(res: Response, error: ConnectionError): undefined {
  noteRefusal(res, error.code);
  res
    .status(error.httpStatus)
    .json({ jsonrpc: "2.0", error: { code: error.rpcCode, message: error.message }, id: null });
  return undefined;
}

/**
 * The context a POST /messages runs in: its SSE session's, with the message's own key. A session opened
 * with a key serves its tools only to messages that send that key; undefined once a message is refused.
 * With a key check, each message's key is checked again, so a key revoked mid-session is recorded, and
 * `enforce` refuses it on a session that has keyed tools (`keyed`) the key no longer passes for.
 */
export function messageContext(
  session: RequestContext,
  req: Request,
  res: Response,
  keyChecker?: KeyChecker,
  keyed: readonly KeyedToolset[] = [],
): RequestContext | undefined {
  const apiKey = callerApiKey(req);
  if (session.apiKey !== undefined && apiKey !== session.apiKey) {
    const message = "Send each message with the x-api-key this SSE session was opened with.";
    return refuse(res, new ConnectionError(403, "SSE_KEY_MISMATCH", message));
  }
  // A keyed session's messages carry its key, so this verdict replaces the one it opened with.
  const { check, refused } = checkKey(res, apiKey, keyChecker, keyed[0] ?? "swap");
  const toolset = keyed.find(name => refused?.[name]);
  const refusal = toolset && refused?.[toolset];
  if (toolset && refusal) return refuse(res, keyRefusalError(refusal, toolset));
  return { ...session, apiKey, keyCheck: check };
}

/** A connection's settings, resolved once; undefined once it has been refused. */
export function resolveConnection(
  req: Request,
  res: Response,
  swapToolsEnabled: boolean,
  bridgeToolsEnabled = false,
  keyChecker?: KeyChecker,
): { context: RequestContext; toolsets: ToolSelection } | undefined {
  const rawKey = req.get("x-api-key");
  const keyStatus = apiKeyStatus(rawKey);
  const apiKey = parseApiKey(rawKey);
  const requested = profileFromRequest(req);
  // Before any refusal, so a refused request's record keeps the verdict: the bridge profile's own, else the swap one's.
  const recorded = parseProfile(requested) === "bridge" ? "bridge" : "swap";
  const { check, refused } = checkKey(res, apiKey, keyChecker, recorded);
  try {
    const toolsets = selectToolsets(requested, {
      apiKey: keyStatus,
      swapToolsEnabled,
      bridgeToolsEnabled,
      keyRefused: refused,
    });
    const partnerFee = partnerFeeFromRequest(req);
    // Debug: it repeats on every request and the client's instructions say it. Never the value: it may be a secret.
    if (keyStatus === "malformed") logger.debug("x-api-key is not a SODAX API key (sodax_…); calls go out keyless");
    return { context: { apiKey, partnerFee, keyCheck: check }, toolsets };
  } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    return refuse(res, error);
  }
}
