#!/usr/bin/env node
/**
 * CLI entrypoint for the API drift check.
 * Exits 1 on breaking drift or when a spec can't be read, and 0 otherwise: news is printed, not failed on.
 * Wire into CI / pre-deploy gates via `pnpm check:drift`.
 */

import { appendFileSync, writeSync } from "node:fs";
import { SODAX_ENV_ERROR } from "../constants.js";
import { checkApiDrift } from "../services/apiDriftCheck.js";

// Like main(): a bad SODAX_ENV must not fall back to checking production.
if (SODAX_ENV_ERROR) throw new Error(SODAX_ENV_ERROR);

// notify: false — the CLI must stay side-effect-free (no Discord POST) on
// developer machines; the runtime notifier is opt-in at server startup only.
const report = await checkApiDrift({ notify: false });
// The log holds the issues as one record; a person reading CI wants a line each, with any spec not read.
// Synchronous, as exit follows.
if (report.details) {
  writeSync(2, `${report.details}\n`);
  // On a green run nobody opens the log, so the news also goes on the run's page.
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) appendFileSync(summary, `\`\`\`\n${report.details}\n\`\`\`\n`);
}
process.exit(report.checked && !report.hasBreaking ? 0 : 1);
