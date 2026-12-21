import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  runCaptureLead,
  type CaptureLeadDependencies,
  type EarlierSubmission,
} from "./lead-capture.helpers.ts";
import type { LeadCapturePayload } from "./signup-and-enroll.helpers.ts";

const COMPLETED: LeadCapturePayload = {
  firstName: "Ada",
  lastName: "Lovelace",
  email: "ada@example.com",
  phoneE164: "+919876543210",
  center: "Kwality House, Kemps Corner",
  waiverAccepted: true,
  stage: "completed",
};
const PARTIAL: LeadCapturePayload = { ...COMPLETED, waiverAccepted: false, stage: "partial" };

const NEW_ROW = { id: "bbbb", createdAt: "2026-12-21T10:00:00.000+00:00" };
const EARLIER: EarlierSubmission = {
  id: "aaaa",
  createdAt: "2026-12-14T09:00:00.000+00:00",
  momenceReceived: true,
};

type Calls = {
  respondIo: number;
  momence: number;
  folds: Array<[string, string, string]>;
  outcomes: Array<{ id: string; error?: string | null; ok: boolean }>;
  stored: number;
};

function fakeDeps({
  earlier = null as EarlierSubmission | null,
  folds = true,
  storeWorks = true,
  recentlyCompleted = false,
} = {}): { deps: CaptureLeadDependencies; calls: Calls } {
  const calls: Calls = { respondIo: 0, momence: 0, folds: [], outcomes: [], stored: 0 };
  const deps: CaptureLeadDependencies = {
    recordSubmission: async () => {
      calls.stored++;
      return storeWorks ? { stored: true, row: NEW_ROW } : { stored: false, error: "down" };
    },
    findEarlierSubmission: async () => earlier,
    hasRecentCompletedSubmission: async () => recentlyCompleted,
    foldRepeatSubmission: async (table, repeatId, originalId) => {
      calls.folds.push([table, repeatId, originalId]);
      return folds;
    },
    recordSubmissionOutcome: async (row, outcome) => {
      calls.outcomes.push({ id: row.id, ok: outcome.ok, error: outcome.error });
    },
    syncRespondIo: async () => {
      calls.respondIo++;
    },
    sendLeadToMomence: async () => {
      calls.momence++;
      return { ok: true };
    },
  };
  return { deps, calls };
}

describe("Lead capture: first submission", () => {
  it("welcomes the person, files the Momence lead and stores the outcome", async () => {
    const { deps, calls } = fakeDeps();

    const result = await runCaptureLead(COMPLETED, { sendToMomence: true }, deps);

    assert.deepEqual(result, { ok: true, repeat: false });
    assert.equal(calls.respondIo, 1);
    assert.equal(calls.momence, 1);
    assert.deepEqual(calls.folds, []);
    assert.deepEqual(calls.outcomes, [{ id: "bbbb", ok: true, error: undefined }]);
  });

  it("still welcomes but sends no lead on /skip-lead", async () => {
    const { deps, calls } = fakeDeps();

    const result = await runCaptureLead(COMPLETED, { sendToMomence: false }, deps);

    assert.equal(result.repeat, false);
    assert.equal(result.skipped, true);
    assert.equal(calls.respondIo, 1);
    assert.equal(calls.momence, 0);
  });

  // An unreachable store must never cost someone their signup or their welcome.
  it("treats the person as new when the store cannot be written", async () => {
    const { deps, calls } = fakeDeps({ storeWorks: false, earlier: EARLIER });

    const result = await runCaptureLead(COMPLETED, { sendToMomence: true }, deps);

    assert.equal(result.repeat, false);
    assert.equal(calls.respondIo, 1);
    assert.equal(calls.momence, 1);
  });
});

describe("Lead capture: repeat submission", () => {
  it("sends no second welcome or Momence lead, and folds the row away", async () => {
    const { deps, calls } = fakeDeps({ earlier: EARLIER });

    const result = await runCaptureLead(COMPLETED, { sendToMomence: true }, deps);

    assert.equal(result.repeat, true);
    assert.equal(result.skipped, true);
    assert.equal(calls.respondIo, 0);
    assert.equal(calls.momence, 0);
    assert.deepEqual(calls.folds, [["signup_submissions", "bbbb", "aaaa"]]);
    // Folded: the earlier row keeps its own outcome; the repeat row is gone.
    assert.deepEqual(calls.outcomes, []);
  });

  it("marks the repeat row when the fold is not available yet", async () => {
    const { deps, calls } = fakeDeps({ earlier: EARLIER, folds: false });

    await runCaptureLead(COMPLETED, { sendToMomence: true }, deps);

    assert.equal(calls.outcomes.length, 1);
    assert.equal(calls.outcomes[0].id, "bbbb");
    assert.match(String(calls.outcomes[0].error), /^Repeat of a submission stored at/);
  });

  it("files the lead once more when Momence never got the earlier one", async () => {
    const { deps, calls } = fakeDeps({ earlier: { ...EARLIER, momenceReceived: false } });

    const result = await runCaptureLead(COMPLETED, { sendToMomence: true }, deps);

    assert.equal(result.repeat, true);
    assert.equal(result.ok, true);
    assert.equal(calls.momence, 1);
    assert.equal(calls.respondIo, 0);
    // The verdict goes on the row that stays: the earlier one.
    assert.deepEqual(calls.outcomes, [{ id: "aaaa", ok: true, error: undefined }]);
  });
});

describe("Lead capture: partial", () => {
  it("updates respond.io without a welcome and stores the partial", async () => {
    const { deps, calls } = fakeDeps();

    const result = await runCaptureLead(PARTIAL, { sendToMomence: true }, deps);

    assert.equal(result.skipped, true);
    assert.equal(calls.respondIo, 1);
    assert.equal(calls.momence, 0);
    assert.equal(calls.stored, 1);
  });

  it("folds a second partial into the first", async () => {
    const { deps, calls } = fakeDeps({ earlier: EARLIER });

    await runCaptureLead(PARTIAL, { sendToMomence: true }, deps);

    assert.deepEqual(calls.folds, [["partial_submissions", "bbbb", "aaaa"]]);
  });

  it("does nothing for someone who already signed up", async () => {
    const { deps, calls } = fakeDeps({ recentlyCompleted: true });

    const result = await runCaptureLead(PARTIAL, { sendToMomence: true }, deps);

    assert.equal(result.skipped, true);
    assert.equal(calls.respondIo, 0);
    assert.equal(calls.stored, 0);
  });
});
