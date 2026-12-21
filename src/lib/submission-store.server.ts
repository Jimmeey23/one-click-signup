// Writes each submission to Supabase. Server-only: this uses the service role key, which
// bypasses row-level security and must never reach the browser.
//
// PostgREST is called directly rather than through supabase-js for the same reason
// route-store.functions.ts does - the SDK builds a Realtime client on construction, which
// throws on Node 20 for want of a native WebSocket.
import type { LeadCapturePayload } from "./signup-and-enroll.helpers.ts";
import {
  buildSubmissionRow,
  partialPruneFilter,
  tableForStage,
  submissionOutcomeColumns,
  COMPLETED_SUBMISSIONS_TABLE,
  PARTIAL_SUBMISSIONS_TABLE,
  type SubmissionWebhookOutcome,
} from "./submission-store.helpers.ts";
import {
  DUPLICATE_SUBMISSION_WINDOW_MS,
  type EarlierSubmission,
  type StoredSubmissionRef,
  type SubmissionTable,
} from "./lead-capture.helpers.ts";

/** Columns added by later migrations; dropped and retried if the database lacks them. */
const OPTIONAL_COLUMNS = new Set([
  "lead_source",
  "quiz_answers",
  "ad_id",
  "adset_id",
  "adgroup_id",
  "campaign_id",
  "gbraid",
  "wbraid",
  "site_source",
  "placement",
]);

function submissionStoreConfig() {
  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return { url: url.replace(/\/+$/, ""), key };
}

export type { StoredSubmissionRef } from "./lead-capture.helpers.ts";

/**
 * Stores one submission. Never throws: a submission record is an audit trail, and losing
 * it must not cost the member their signup. Returns whether the row was written so the
 * caller can log it, and the row itself when it was.
 */
export async function recordSubmission(
  payload: LeadCapturePayload,
  outcome: SubmissionWebhookOutcome,
): Promise<{ stored: boolean; error?: string; row?: StoredSubmissionRef }> {
  const config = submissionStoreConfig();
  if (!config) {
    console.warn(
      "SUPABASE_SERVICE_ROLE_KEY not set - skipping submission record. Submissions are not being saved.",
    );
    return { stored: false, error: "Submission store is not configured" };
  }

  const table = tableForStage(payload.stage);
  try {
    const row = buildSubmissionRow(payload, outcome);
    const post = (body: unknown) =>
      fetch(`${config.url}/rest/v1/${table}?select=id,created_at`, {
        method: "POST",
        headers: {
          apikey: config.key,
          Authorization: `Bearer ${config.key}`,
          "Content-Type": "application/json",
          Prefer: "return=representation",
        },
        body: JSON.stringify(body),
      });
    let res = await post(row);
    // PGRST204 = unknown column: an optional column (quiz answers, ad ids) is not migrated
    // yet. Keep the row (the values are still in `raw`) rather than losing the submission.
    const optional = Object.keys(row).filter((k) => OPTIONAL_COLUMNS.has(k));
    if (!res.ok && res.status === 400 && optional.length > 0) {
      const detail = await res
        .clone()
        .text()
        .catch(() => "");
      if (detail.includes("PGRST204")) {
        const fallback: Record<string, unknown> = { ...row };
        for (const k of optional) delete fallback[k];
        console.warn(`Submission store missing optional columns (${optional.join(", ")}) - retrying without them`);
        res = await post(fallback);
      }
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.error("Submission record failed:", res.status, detail);
      return { stored: false, error: `Submission record ${res.status}` };
    }

    const rows = (await res.json().catch(() => [])) as Array<{ id?: string; created_at?: string }>;
    const inserted = rows?.[0];

    // They finished, so whatever they left in the partial table is no longer an abandoned
    // signup. Dropping it keeps partial_submissions a list of people to chase and nothing
    // else. Their details are all in the completed row, which was just written.
    if (table === COMPLETED_SUBMISSIONS_TABLE) await prunePartialSubmissions(config, payload);

    return {
      stored: true,
      row:
        inserted?.id && inserted.created_at
          ? { id: inserted.id, createdAt: inserted.created_at }
          : undefined,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : "Submission record failed";
    console.error("Submission record failed:", message);
    return { stored: false, error: message };
  }
}

/** Fills in the lead webhook's verdict on a row stored before the webhook ran. */
export async function recordSubmissionOutcome(
  row: StoredSubmissionRef,
  outcome: SubmissionWebhookOutcome,
): Promise<void> {
  const config = submissionStoreConfig();
  if (!config) return;
  try {
    const query = new URLSearchParams({ id: `eq.${row.id}` });
    const res = await fetch(`${config.url}/rest/v1/${COMPLETED_SUBMISSIONS_TABLE}?${query}`, {
      method: "PATCH",
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(submissionOutcomeColumns(outcome)),
    });
    if (!res.ok) {
      console.warn(
        "Submission outcome update failed:",
        res.status,
        await res.text().catch(() => ""),
      );
    }
  } catch (e) {
    console.warn(
      "Submission outcome update failed:",
      e instanceof Error ? e.message : "unknown error",
    );
  }
}

export { DUPLICATE_SUBMISSION_WINDOW_MS } from "./lead-capture.helpers.ts";

/**
 * Where to look for someone's earlier sends: the same phone or email, in the same table,
 * inside the repeat window. A parent registering a second child is a new lead, not a
 * repeat of the first; and a Juniors registration never makes the parent's own adult
 * signup a repeat.
 */
function sameSubmitterQuery(
  payload: LeadCapturePayload,
  window: { from: string; to: string },
  select: string,
): URLSearchParams | null {
  const filter = partialPruneFilter(payload);
  if (!filter) return null;
  return new URLSearchParams({
    select,
    or: filter,
    and: `(created_at.gte.${window.from},created_at.lte.${window.to})`,
    child_name: payload.childName?.trim() ? `eq.${payload.childName.trim()}` : "is.null",
    order: "created_at.asc,id.asc",
    limit: "50",
  });
}

/**
 * The earliest earlier submission, inside the window, that makes `row` a repeat - if there
 * is one. Called after `row` is stored, so two sends racing each other both see one
 * another and only the first is treated as new.
 *
 * `momenceReceived` is false only when every earlier send's lead webhook explicitly failed:
 * Momence never got this person, so the repeat may still carry the lead there - but it is
 * a repeat all the same, so respond.io and Meta are not sent anything twice.
 *
 * Fails open: an unreadable store must never block a real lead, so any error here is
 * logged and treated as "not a repeat".
 */
export async function findEarlierSubmission(
  payload: LeadCapturePayload,
  row: StoredSubmissionRef,
  table: SubmissionTable = COMPLETED_SUBMISSIONS_TABLE,
): Promise<EarlierSubmission | null> {
  const config = submissionStoreConfig();
  if (!config) return null;

  const createdAtMs = Date.parse(row.createdAt);
  if (Number.isNaN(createdAtMs)) return null;

  const query = sameSubmitterQuery(
    payload,
    {
      from: new Date(createdAtMs - DUPLICATE_SUBMISSION_WINDOW_MS).toISOString(),
      to: row.createdAt,
    },
    "id,created_at,lead_webhook_ok",
  );
  if (!query) return null;

  try {
    const res = await fetch(`${config.url}/rest/v1/${table}?${query}`, {
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      console.warn("Duplicate submission check failed:", res.status, await res.text().catch(() => ""));
      return null;
    }
    const rows = (await res.json()) as Array<{
      id?: string;
      created_at?: string;
      lead_webhook_ok?: boolean | null;
    }>;
    const earlier = rows.filter((candidate) => {
      if (!candidate.id || !candidate.created_at || candidate.id === row.id) return false;
      const candidateMs = Date.parse(candidate.created_at);
      if (Number.isNaN(candidateMs)) return false;
      // Same timestamp: the lower id wins, so exactly one of a tied pair goes through.
      return candidateMs < createdAtMs || (candidateMs === createdAtMs && candidate.id < row.id);
    });
    const first = earlier[0];
    if (!first?.id || !first.created_at) return null;
    return {
      id: first.id,
      createdAt: first.created_at,
      momenceReceived: earlier.some((candidate) => candidate.lead_webhook_ok !== false),
    };
  } catch (e) {
    console.warn("Duplicate submission check failed:", e instanceof Error ? e.message : "unknown error");
    return null;
  }
}

/**
 * Whether this person completed the form inside the repeat window. A partial capture from
 * someone who already signed up is not an abandoned signup, so it is neither stored nor
 * sent to respond.io (where it would tag them "Partial Signup"). Fails open to false.
 */
export async function hasRecentCompletedSubmission(payload: LeadCapturePayload): Promise<boolean> {
  const config = submissionStoreConfig();
  if (!config) return false;

  const now = Date.now();
  const query = sameSubmitterQuery(
    payload,
    {
      from: new Date(now - DUPLICATE_SUBMISSION_WINDOW_MS).toISOString(),
      to: new Date(now + 60_000).toISOString(),
    },
    "id",
  );
  if (!query) return false;
  query.set("limit", "1");

  try {
    const res = await fetch(`${config.url}/rest/v1/${COMPLETED_SUBMISSIONS_TABLE}?${query}`, {
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        Accept: "application/json",
      },
    });
    if (!res.ok) {
      console.warn("Completed submission check failed:", res.status, await res.text().catch(() => ""));
      return false;
    }
    const rows = (await res.json()) as unknown[];
    return Array.isArray(rows) && rows.length > 0;
  } catch (e) {
    console.warn("Completed submission check failed:", e instanceof Error ? e.message : "unknown error");
    return false;
  }
}

/**
 * Folds a repeat into the person's earlier row, so the table keeps one row per person:
 * the earlier row's repeat_count goes up and it keeps the repeat's raw payload as
 * last_repeat_raw, and the repeat's own row is removed. Both happen in one database
 * function (see the 20261221 migration), so a row is never lost half way.
 *
 * Returns false when the fold did not happen - the function is not migrated yet, or the
 * store errored - and the caller then leaves the repeat row in place, marked as a repeat.
 */
export async function foldRepeatSubmission(
  table: SubmissionTable,
  repeatId: string,
  originalId: string,
): Promise<boolean> {
  const config = submissionStoreConfig();
  if (!config || repeatId === originalId) return false;
  try {
    const res = await fetch(`${config.url}/rest/v1/rpc/fold_repeat_submission`, {
      method: "POST",
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ p_table: table, p_repeat_id: repeatId, p_original_id: originalId }),
    });
    if (!res.ok) {
      console.warn("Repeat submission fold failed:", res.status, await res.text().catch(() => ""));
      return false;
    }
    return (await res.json().catch(() => false)) === true;
  } catch (e) {
    console.warn("Repeat submission fold failed:", e instanceof Error ? e.message : "unknown error");
    return false;
  }
}

/**
 * Removes the partial rows belonging to someone who has now completed the form. Failures
 * are logged and swallowed: a stale partial row is a reporting wrinkle, never a reason to
 * fail a submission that has already been stored.
 */
async function prunePartialSubmissions(
  config: { url: string; key: string },
  payload: LeadCapturePayload,
): Promise<void> {
  const filter = partialPruneFilter(payload);
  if (!filter) return;

  const query = new URLSearchParams({ or: filter });
  try {
    const res = await fetch(`${config.url}/rest/v1/${PARTIAL_SUBMISSIONS_TABLE}?${query}`, {
      method: "DELETE",
      headers: {
        apikey: config.key,
        Authorization: `Bearer ${config.key}`,
        Prefer: "return=minimal",
      },
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      console.warn("Partial submission cleanup failed:", res.status, detail);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : "Partial submission cleanup failed";
    console.warn("Partial submission cleanup failed:", message);
  }
}
