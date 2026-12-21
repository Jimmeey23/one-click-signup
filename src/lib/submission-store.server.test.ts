import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";

import type { LeadCapturePayload } from "./signup-and-enroll.helpers.ts";
import {
  DUPLICATE_SUBMISSION_WINDOW_MS,
  findEarlierSubmission,
  foldRepeatSubmission,
  hasRecentCompletedSubmission,
  recordSubmission,
} from "./submission-store.server.ts";

const BASE: LeadCapturePayload = {
  firstName: "Ada",
  lastName: "Lovelace",
  email: "Ada@Example.com",
  phoneE164: "+919876543210",
  center: "Kwality House, Kemps Corner",
  waiverAccepted: true,
  stage: "completed",
};

const ROW = { id: "bbbb", createdAt: "2026-09-19T15:00:00.000+00:00" };
const realFetch = globalThis.fetch;
let requested: Array<{ url: string; method: string }> = [];

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requested.push({ url: String(input), method: init?.method ?? "GET" });
    return await handler(String(input));
  }) as typeof fetch;
}

describe("Earlier submission check", () => {
  beforeEach(() => {
    requested = [];
    process.env.SUPABASE_URL = "https://store.example.com/";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("reports the earliest earlier send that makes this one a repeat", async () => {
    stubFetch(() =>
      Response.json([
        { id: "aaaa", created_at: "2026-09-12T14:47:24.726615+00:00", lead_webhook_ok: true },
        { id: "cccc", created_at: "2026-09-19T14:00:00.000+00:00", lead_webhook_ok: null },
        { id: ROW.id, created_at: ROW.createdAt, lead_webhook_ok: null },
      ]),
    );

    assert.deepEqual(await findEarlierSubmission(BASE, ROW), {
      id: "aaaa",
      createdAt: "2026-09-12T14:47:24.726615+00:00",
      momenceReceived: true,
    });
  });

  // Two sends racing each other: both rows are stored before either checks.
  it("lets only the first of two racing sends through", async () => {
    const first = { id: "aaaa", createdAt: "2026-09-19T14:59:58.000+00:00" };
    const rows = [
      { id: first.id, created_at: first.createdAt, lead_webhook_ok: null },
      { id: ROW.id, created_at: ROW.createdAt, lead_webhook_ok: null },
    ];
    stubFetch(() => Response.json(rows));

    assert.equal(await findEarlierSubmission(BASE, first), null);
    assert.notEqual(await findEarlierSubmission(BASE, ROW), null);
  });

  it("breaks a timestamp tie by id, so exactly one of the pair goes through", async () => {
    const twin = { id: "aaaa", createdAt: ROW.createdAt };
    stubFetch(() =>
      Response.json([
        { id: twin.id, created_at: ROW.createdAt, lead_webhook_ok: null },
        { id: ROW.id, created_at: ROW.createdAt, lead_webhook_ok: null },
      ]),
    );

    assert.equal(await findEarlierSubmission(BASE, twin), null);
    assert.notEqual(await findEarlierSubmission(BASE, ROW), null);
  });

  // Still a repeat (no second welcome, no second Meta Lead), but Momence never got it.
  it("marks a repeat whose earlier webhooks all failed as not received by Momence", async () => {
    stubFetch(() =>
      Response.json([
        { id: "aaaa", created_at: "2026-09-19T14:59:00.000+00:00", lead_webhook_ok: false },
      ]),
    );

    assert.deepEqual(await findEarlierSubmission(BASE, ROW), {
      id: "aaaa",
      createdAt: "2026-09-19T14:59:00.000+00:00",
      momenceReceived: false,
    });
  });

  it("looks only at the same person's submissions inside the 30-day window", async () => {
    stubFetch(() => Response.json([]));

    await findEarlierSubmission(BASE, ROW);

    assert.equal(DUPLICATE_SUBMISSION_WINDOW_MS, 30 * 24 * 60 * 60 * 1000);
    const url = new URL(requested[0].url);
    assert.equal(url.pathname, "/rest/v1/signup_submissions");
    const since = new Date(Date.parse(ROW.createdAt) - DUPLICATE_SUBMISSION_WINDOW_MS);
    assert.equal(
      url.searchParams.get("and"),
      `(created_at.gte.${since.toISOString()},created_at.lte.${ROW.createdAt})`,
    );
    assert.equal(
      url.searchParams.get("or"),
      '(phone_e164.eq."+919876543210",email.ilike."Ada@Example.com")',
    );
    assert.equal(url.searchParams.get("child_name"), "is.null");
  });

  it("checks the partial table when asked to", async () => {
    stubFetch(() => Response.json([]));

    await findEarlierSubmission(BASE, ROW, "partial_submissions");

    assert.equal(new URL(requested[0].url).pathname, "/rest/v1/partial_submissions");
  });

  it("matches a Juniors registration only against the same child", async () => {
    stubFetch(() => Response.json([]));

    await findEarlierSubmission({ ...BASE, childName: " Ivy " }, ROW);

    assert.equal(new URL(requested[0].url).searchParams.get("child_name"), "eq.Ivy");
  });

  // A store we cannot read must never hold back a real lead.
  it("fails open when the store errors", async () => {
    stubFetch(() => {
      throw new Error("network down");
    });

    assert.equal(await findEarlierSubmission(BASE, ROW), null);
    assert.equal(await hasRecentCompletedSubmission(BASE), false);
    assert.equal(await foldRepeatSubmission("signup_submissions", ROW.id, "aaaa"), false);
  });

  it("fails open when the store is not configured", async () => {
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    stubFetch(() => Response.json([{ id: "aaaa", created_at: "2026-09-19T14:47:24Z" }]));

    assert.equal(await findEarlierSubmission(BASE, ROW), null);
    assert.equal(await hasRecentCompletedSubmission(BASE), false);
    assert.deepEqual(requested, []);
  });
});

describe("Recent completed submission check", () => {
  beforeEach(() => {
    requested = [];
    process.env.SUPABASE_URL = "https://store.example.com/";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("is true when the same person completed the form inside the window", async () => {
    stubFetch(() => Response.json([{ id: "aaaa" }]));

    assert.equal(await hasRecentCompletedSubmission(BASE), true);
    const url = new URL(requested[0].url);
    assert.equal(url.pathname, "/rest/v1/signup_submissions");
    assert.equal(url.searchParams.get("limit"), "1");
  });

  it("is false when they have not", async () => {
    stubFetch(() => Response.json([]));

    assert.equal(await hasRecentCompletedSubmission(BASE), false);
  });
});

describe("Repeat fold", () => {
  beforeEach(() => {
    requested = [];
    process.env.SUPABASE_URL = "https://store.example.com/";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("calls the database function with the table and both ids", async () => {
    let body = "";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requested.push({ url: String(input), method: init?.method ?? "GET" });
      body = String(init?.body ?? "");
      return Response.json(true);
    }) as typeof fetch;

    assert.equal(await foldRepeatSubmission("signup_submissions", "bbbb", "aaaa"), true);
    assert.equal(new URL(requested[0].url).pathname, "/rest/v1/rpc/fold_repeat_submission");
    assert.equal(requested[0].method, "POST");
    assert.deepEqual(JSON.parse(body), {
      p_table: "signup_submissions",
      p_repeat_id: "bbbb",
      p_original_id: "aaaa",
    });
  });

  // Before the migration is applied the function does not exist; the repeat row stays.
  it("reports no fold when the function is missing", async () => {
    stubFetch(() => Response.json({ code: "PGRST202" }, { status: 404 }));

    assert.equal(await foldRepeatSubmission("signup_submissions", "bbbb", "aaaa"), false);
  });

  it("never folds a row into itself", async () => {
    stubFetch(() => Response.json(true));

    assert.equal(await foldRepeatSubmission("signup_submissions", "aaaa", "aaaa"), false);
    assert.deepEqual(requested, []);
  });
});

describe("Submission record", () => {
  beforeEach(() => {
    requested = [];
    process.env.SUPABASE_URL = "https://store.example.com/";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  });

  it("returns the stored row so its outcome can be filled in later", async () => {
    stubFetch((url) =>
      url.includes("signup_submissions")
        ? Response.json([{ id: ROW.id, created_at: ROW.createdAt }], { status: 201 })
        : new Response(null, { status: 204 }),
    );

    const stored = await recordSubmission(BASE, { ok: false, skipped: true });

    assert.deepEqual(stored, { stored: true, row: ROW });
    assert.equal(requested[0].method, "POST");
  });
});
