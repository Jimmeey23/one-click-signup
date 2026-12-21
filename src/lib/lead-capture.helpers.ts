// Decides what one form submission sets off: the stored row, respond.io (and with it the
// WhatsApp welcome), and the Momence lead webhook. Kept apart from momence.functions.ts so
// the decisions can be tested without a network, Momence, respond.io or a database.
import type { LeadCapturePayload } from "./signup-and-enroll.helpers.ts";
import type { SubmissionWebhookOutcome } from "./submission-store.helpers.ts";

/**
 * How far back an earlier submission from the same phone or email still makes a new one a
 * repeat. Thirty days matches respond.io's monthly billing cycle, so a person is welcomed
 * on WhatsApp once in it, and it covers the reload-and-resend and come-back-next-week
 * repeats seen in the stored submissions. After that, a returning person is a new lead.
 */
export const DUPLICATE_SUBMISSION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export type SubmissionTable = "signup_submissions" | "partial_submissions";

/** The stored row, so its outcome can be filled in once the lead webhook has run. */
export type StoredSubmissionRef = { id: string; createdAt: string };

export type EarlierSubmission = {
  id: string;
  createdAt: string;
  /** False only when every earlier send's lead webhook explicitly failed. */
  momenceReceived: boolean;
};

export type CaptureLeadResult = {
  ok: boolean;
  error?: string | null;
  skipped?: boolean;
  /**
   * True when this person already submitted inside the window. Nothing is sent to
   * respond.io for it, and the caller must hold back the Meta Lead events too.
   */
  repeat?: boolean;
};

export type CaptureLeadDependencies = {
  recordSubmission: (
    payload: LeadCapturePayload,
    outcome: SubmissionWebhookOutcome,
  ) => Promise<{ stored: boolean; error?: string; row?: StoredSubmissionRef }>;
  findEarlierSubmission: (
    payload: LeadCapturePayload,
    row: StoredSubmissionRef,
    table: SubmissionTable,
  ) => Promise<EarlierSubmission | null>;
  hasRecentCompletedSubmission: (payload: LeadCapturePayload) => Promise<boolean>;
  foldRepeatSubmission: (
    table: SubmissionTable,
    repeatId: string,
    originalId: string,
  ) => Promise<boolean>;
  recordSubmissionOutcome: (
    row: StoredSubmissionRef,
    outcome: SubmissionWebhookOutcome,
  ) => Promise<void>;
  /** Saves the contact and, for a completed signup, sends the WhatsApp welcome. */
  syncRespondIo: (payload: LeadCapturePayload) => Promise<void>;
  sendLeadToMomence: (payload: LeadCapturePayload) => Promise<{ ok: boolean; error?: string }>;
};

const PARTIAL_OUTCOME: SubmissionWebhookOutcome = {
  ok: false,
  error: "Partial leads are not sent to Momence",
  skipped: true,
};

/**
 * Stores the submission, then decides what else it reaches.
 *
 * The row is stored first and the repeat check runs against it, so two sends arriving
 * together each see the other and only the earlier one is treated as new. A repeat
 * (same phone or email inside the window):
 * - is folded into the earlier row, so the store keeps one row per person;
 * - sends nothing to respond.io, so nobody gets the WhatsApp welcome twice;
 * - is not filed in Momence again, unless every earlier attempt's webhook failed;
 * - comes back with `repeat: true`, so the page holds back the Meta Lead events.
 *
 * Nothing here ever throws over the store: a store that cannot be read or written fails
 * open, and the person is treated as new rather than losing their signup.
 */
export async function runCaptureLead(
  payload: LeadCapturePayload,
  { sendToMomence = true }: { sendToMomence?: boolean },
  deps: CaptureLeadDependencies,
): Promise<CaptureLeadResult> {
  if (payload.stage === "partial") return capturePartial(payload, deps);

  const stored = await deps.recordSubmission(payload, { ok: false, skipped: true });
  if (!stored.stored) {
    console.warn("[debug:signup] submission not recorded", { error: stored.error });
  }
  const row = stored.row;
  const earlier = row
    ? await deps.findEarlierSubmission(payload, row, "signup_submissions")
    : null;

  if (!row || !earlier) {
    await deps.syncRespondIo(payload);
    const outcome: SubmissionWebhookOutcome = sendToMomence
      ? await deps.sendLeadToMomence(payload)
      : { ok: false, error: "Lead webhook not sent for this signup", skipped: true };
    if (row) await deps.recordSubmissionOutcome(row, outcome);
    return { ...outcome, repeat: false };
  }

  console.warn("[debug:signup] repeat submission - welcome, lead webhook and Meta not resent", {
    previouslyStoredAt: earlier.createdAt,
  });
  const folded = await deps.foldRepeatSubmission("signup_submissions", row.id, earlier.id);

  let outcome: SubmissionWebhookOutcome;
  if (!earlier.momenceReceived && sendToMomence) {
    // Momence never got this person, so this attempt is the one that files the lead.
    outcome = await deps.sendLeadToMomence(payload);
    await deps.recordSubmissionOutcome(
      folded ? { id: earlier.id, createdAt: earlier.createdAt } : row,
      outcome,
    );
  } else {
    outcome = {
      ok: false,
      error: `Repeat of a submission stored at ${earlier.createdAt} - not resent`,
      skipped: true,
    };
    if (!folded) await deps.recordSubmissionOutcome(row, outcome);
  }
  return { ...outcome, repeat: true };
}

async function capturePartial(
  payload: LeadCapturePayload,
  deps: CaptureLeadDependencies,
): Promise<CaptureLeadResult> {
  // Someone who already signed up is not an abandoned signup.
  if (await deps.hasRecentCompletedSubmission(payload)) {
    return {
      ok: false,
      error: "Already signed up inside the repeat window - partial not stored",
      skipped: true,
    };
  }

  // A partial never sends the welcome, so respond.io is safe to update every time: it
  // keeps the contact's details current for the team chasing the abandoned form.
  await deps.syncRespondIo(payload);
  const stored = await deps.recordSubmission(payload, PARTIAL_OUTCOME);
  if (!stored.stored) {
    console.warn("[debug:signup] submission not recorded", { error: stored.error });
  } else if (stored.row) {
    const earlier = await deps.findEarlierSubmission(payload, stored.row, "partial_submissions");
    if (earlier) await deps.foldRepeatSubmission("partial_submissions", stored.row.id, earlier.id);
  }
  return PARTIAL_OUTCOME;
}
