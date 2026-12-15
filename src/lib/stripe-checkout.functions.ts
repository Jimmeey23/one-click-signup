import { createServerFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import Stripe from "stripe";
import { z } from "zod";
import {
  buildCompatibleMembershipsRequest,
  buildNewcomersMembershipCheckoutRequest,
  buildBengaluruIntroMembershipCheckoutRequest,
  bengaluruIntroMembershipIdForLocation,
  findCompatibleBoughtMembershipId,
  isPaidNewcomersClassName,
  isBengaluruLocation,
  NEWCOMERS_2_FOR_1_MEMBERSHIP_ID,
  BENGALURU_MOMENCE_HOST_ID,
  type CompatibleMembershipsResponse,
} from "./momence-booking.helpers.ts";
import { momenceFetch, requireServerEnv } from "./momence.server.ts";
import { bookSessionWithMomenceMembership } from "./momence-sessions.functions.ts";
import {
  buildNewcomersCheckoutSessionParams,
  buildBengaluruCheckoutSessionParams,
  type NewcomersCheckoutMetadata,
  type BengaluruCheckoutMetadata,
} from "./stripe-checkout.helpers.ts";

const STRIPE_API_VERSION = "2026-05-27.dahlia";
const NEWCOMERS_MEMBERSHIP_LABEL = "Newcomers 2 For 1";

const CheckoutSessionInput = z.object({
  memberId: z.number().int().positive(),
  sessionId: z.number().int().positive(),
  homeLocationId: z.number().int().positive(),
  className: z.string().trim().min(1).max(200),
  sessionStartsAt: z.string().datetime(),
  successUrl: z.string().url(),
  cancelUrl: z.string().url(),
});

const CompleteCheckoutInput = z.object({
  checkoutSessionId: z.string().trim().min(1).max(200),
  memberId: z.number().int().positive(),
  sessionId: z.number().int().positive(),
  homeLocationId: z.number().int().positive(),
});

const CheckoutMetadataSchema = z.object({
  memberId: z.coerce.number().int().positive(),
  sessionId: z.coerce.number().int().positive(),
  homeLocationId: z.coerce.number().int().positive(),
  membershipId: z.coerce.number().int().positive(),
  className: z.string().trim().min(1),
});

let cachedStripe: Stripe | null = null;
let cachedStripeKey: string | null = null;

async function getStripeClient(): Promise<Stripe> {
  const stripeSecretKey = await requireServerEnv("STRIPE_SECRET_KEY");
  if (cachedStripe && cachedStripeKey === stripeSecretKey) return cachedStripe;

  cachedStripe = new Stripe(stripeSecretKey, {
    apiVersion: STRIPE_API_VERSION,
  });
  cachedStripeKey = stripeSecretKey;
  return cachedStripe;
}

/**
 * A session can be "complete" while still "unpaid" (delayed payment methods), so only the
 * payment status decides. async_payment_succeeded arrives once such a payment clears.
 */
function assertCheckoutSessionPaid(checkoutSession: Stripe.Checkout.Session) {
  if (
    checkoutSession.payment_status !== "paid" &&
    checkoutSession.payment_status !== "no_payment_required"
  ) {
    throw new Error("Stripe Checkout session is not paid yet.");
  }
}

/**
 * The success page and the webhook can fulfil the same payment at the same moment, and
 * each would see no membership yet and buy one. Calls for a checkout already in flight on
 * this instance share that run instead of starting a second.
 */
const fulfilmentsInFlight = new Map<string, Promise<unknown>>();

function fulfilOnce<T>(checkoutSessionId: string, run: () => Promise<T>): Promise<T> {
  const existing = fulfilmentsInFlight.get(checkoutSessionId);
  if (existing) return existing as Promise<T>;
  const promise = run().finally(() => fulfilmentsInFlight.delete(checkoutSessionId));
  fulfilmentsInFlight.set(checkoutSessionId, promise);
  return promise;
}

/** Hosts this request was served on; checkout must only ever return the member here. */
function requestHosts(): Set<string> {
  const hosts = new Set<string>();
  try {
    const request = getRequest();
    const headers = request?.headers;
    for (const value of [headers?.get("x-forwarded-host"), headers?.get("host")]) {
      for (const host of value?.split(",") ?? []) {
        if (host.trim()) hosts.add(host.trim().toLowerCase());
      }
    }
    if (request?.url) hosts.add(new URL(request.url).host.toLowerCase());
  } catch {
    // No request context: nothing to compare against.
  }
  return hosts;
}

function assertSameSiteRedirects(...urls: string[]) {
  const hosts = requestHosts();
  if (hosts.size === 0) return;
  for (const url of urls) {
    if (!hosts.has(new URL(url).host.toLowerCase())) {
      throw new Error("Checkout return URLs must point back to this site.");
    }
  }
}

function parseCheckoutMetadata(metadata: Stripe.Metadata | null | undefined) {
  return CheckoutMetadataSchema.parse(metadata ?? {});
}

function assertCheckoutMatchesExpected(
  metadata: z.infer<typeof CheckoutMetadataSchema>,
  expected?: z.infer<typeof CompleteCheckoutInput>,
) {
  if (metadata.membershipId !== NEWCOMERS_2_FOR_1_MEMBERSHIP_ID) {
    throw new Error("Stripe Checkout session is not for the Newcomers 2 For 1 membership.");
  }
  if (!isPaidNewcomersClassName(metadata.className)) {
    throw new Error("Stripe Checkout session is not for a paid class format.");
  }
  if (!expected) return;
  if (
    metadata.memberId !== expected.memberId ||
    metadata.sessionId !== expected.sessionId ||
    metadata.homeLocationId !== expected.homeLocationId
  ) {
    throw new Error("Stripe Checkout session metadata does not match this booking request.");
  }
}

async function findBoughtNewcomersMembershipId({
  memberId,
  sessionId,
  homeLocationId,
}: {
  memberId: number;
  sessionId: number;
  homeLocationId: number;
}): Promise<number | null> {
  const compatibilityRequest = buildCompatibleMembershipsRequest({
    memberId,
    sessionId,
    homeLocationId,
  });
  const compatibleMemberships = await momenceFetch<CompatibleMembershipsResponse>(
    compatibilityRequest.path,
    {
      method: "POST",
      body: JSON.stringify(compatibilityRequest.body),
    },
  );
  return findCompatibleBoughtMembershipId(compatibleMemberships, NEWCOMERS_2_FOR_1_MEMBERSHIP_ID);
}

async function ensureNewcomersMembership({
  memberId,
  sessionId,
  homeLocationId,
}: {
  memberId: number;
  sessionId: number;
  homeLocationId: number;
}) {
  const existing = await findBoughtNewcomersMembershipId({ memberId, sessionId, homeLocationId });
  if (existing) return;

  const purchaseRequest = buildNewcomersMembershipCheckoutRequest({
    memberId,
    homeLocationId,
    customPaymentNote: "Paid via Stripe Checkout",
  });

  await momenceFetch(purchaseRequest.path, {
    method: "POST",
    body: JSON.stringify(purchaseRequest.body),
  });
}

function isAlreadyFulfilledBookingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("session-bought-membership-already-used") ||
    error.message.includes("err-session-purchase-limit-reached") ||
    error.message.toLowerCase().includes("already booked")
  );
}

export function fulfillNewcomersCheckoutSession(
  checkoutSessionId: string,
  expected?: z.infer<typeof CompleteCheckoutInput>,
) {
  return fulfilOnce(checkoutSessionId, () =>
    fulfillNewcomersCheckoutSessionNow(checkoutSessionId, expected),
  );
}

async function fulfillNewcomersCheckoutSessionNow(
  checkoutSessionId: string,
  expected?: z.infer<typeof CompleteCheckoutInput>,
) {
  const stripe = await getStripeClient();
  const checkoutSession = await stripe.checkout.sessions.retrieve(checkoutSessionId);

  assertCheckoutSessionPaid(checkoutSession);

  const metadata = parseCheckoutMetadata(checkoutSession.metadata);
  assertCheckoutMatchesExpected(metadata, expected);

  const bookingInput = {
    memberId: metadata.memberId,
    sessionId: metadata.sessionId,
    homeLocationId: metadata.homeLocationId,
  };

  await ensureNewcomersMembership(bookingInput);

  try {
    return await bookSessionWithMomenceMembership({
      ...bookingInput,
      membershipId: NEWCOMERS_2_FOR_1_MEMBERSHIP_ID,
      membershipLabel: NEWCOMERS_MEMBERSHIP_LABEL,
    });
  } catch (error) {
    if (isAlreadyFulfilledBookingError(error)) {
      return { booked: true as const, method: "already-booked" as const };
    }
    throw error;
  }
}

const BENGALURU_INTRO_LABEL = "Bengaluru Intro Pack";

function assertBengaluruCheckoutMatchesExpected(
  metadata: z.infer<typeof CheckoutMetadataSchema>,
  expected?: z.infer<typeof CompleteCheckoutInput>,
) {
  if (
    !isBengaluruLocation(metadata.homeLocationId) ||
    metadata.membershipId !== bengaluruIntroMembershipIdForLocation(metadata.homeLocationId)
  ) {
    throw new Error("Stripe Checkout session is not for a Bengaluru intro pack.");
  }
  if (!expected) return;
  if (
    metadata.memberId !== expected.memberId ||
    metadata.sessionId !== expected.sessionId ||
    metadata.homeLocationId !== expected.homeLocationId
  ) {
    throw new Error("Stripe Checkout session metadata does not match this booking request.");
  }
}

async function findBoughtBengaluruMembershipId({
  memberId,
  sessionId,
  homeLocationId,
  membershipId,
}: {
  memberId: number;
  sessionId: number;
  homeLocationId: number;
  membershipId: number;
}): Promise<number | null> {
  const compatibilityRequest = buildCompatibleMembershipsRequest({
    memberId,
    sessionId,
    homeLocationId,
  });
  const compatibleMemberships = await momenceFetch<CompatibleMembershipsResponse>(
    compatibilityRequest.path,
    {
      method: "POST",
      body: JSON.stringify(compatibilityRequest.body),
    },
    "bengaluru",
  );
  return findCompatibleBoughtMembershipId(compatibleMemberships, membershipId);
}

async function ensureBengaluruMembership({
  memberId,
  sessionId,
  homeLocationId,
  membershipId,
}: {
  memberId: number;
  sessionId: number;
  homeLocationId: number;
  membershipId: number;
}) {
  const existing = await findBoughtBengaluruMembershipId({
    memberId,
    sessionId,
    homeLocationId,
    membershipId,
  });
  if (existing) return;

  const purchaseRequest = buildBengaluruIntroMembershipCheckoutRequest({
    memberId,
    homeLocationId,
    customPaymentNote: "Paid via Stripe Checkout",
  });

  await momenceFetch(
    purchaseRequest.path,
    {
      method: "POST",
      body: JSON.stringify(purchaseRequest.body),
    },
    "bengaluru",
  );
}

export function fulfillBengaluruCheckoutSession(
  checkoutSessionId: string,
  expected?: z.infer<typeof CompleteCheckoutInput>,
) {
  return fulfilOnce(checkoutSessionId, () =>
    fulfillBengaluruCheckoutSessionNow(checkoutSessionId, expected),
  );
}

async function fulfillBengaluruCheckoutSessionNow(
  checkoutSessionId: string,
  expected?: z.infer<typeof CompleteCheckoutInput>,
) {
  const stripe = await getStripeClient();
  const checkoutSession = await stripe.checkout.sessions.retrieve(checkoutSessionId);

  assertCheckoutSessionPaid(checkoutSession);

  const metadata = parseCheckoutMetadata(checkoutSession.metadata);
  assertBengaluruCheckoutMatchesExpected(metadata, expected);

  const bookingInput = {
    memberId: metadata.memberId,
    sessionId: metadata.sessionId,
    homeLocationId: metadata.homeLocationId,
  };

  await ensureBengaluruMembership({ ...bookingInput, membershipId: metadata.membershipId });

  try {
    return await bookSessionWithMomenceMembership({
      ...bookingInput,
      membershipId: metadata.membershipId,
      membershipLabel: BENGALURU_INTRO_LABEL,
      hostId: BENGALURU_MOMENCE_HOST_ID,
      momenceAccount: "bengaluru",
    });
  } catch (error) {
    if (isAlreadyFulfilledBookingError(error)) {
      return { booked: true as const, method: "already-booked" as const };
    }
    throw error;
  }
}

/** Returns false for a checkout this app did not create (no booking metadata on it). */
async function fulfillCheckoutSessionByMetadata(checkoutSessionId: string): Promise<boolean> {
  const stripe = await getStripeClient();
  const checkoutSession = await stripe.checkout.sessions.retrieve(checkoutSessionId);
  const parsed = CheckoutMetadataSchema.safeParse(checkoutSession.metadata ?? {});
  if (!parsed.success) return false;

  if (isBengaluruLocation(parsed.data.homeLocationId)) {
    await fulfillBengaluruCheckoutSession(checkoutSessionId);
  } else {
    await fulfillNewcomersCheckoutSession(checkoutSessionId);
  }
  return true;
}

export async function handleStripeWebhook(rawBody: string, signature: string | null) {
  if (!signature) {
    throw new Error("Missing Stripe signature header.");
  }

  const stripe = await getStripeClient();
  const webhookSecret = await requireServerEnv("STRIPE_WEBHOOK_SECRET");
  const event = stripe.webhooks.constructEvent(rawBody, signature, webhookSecret);

  if (
    event.type === "checkout.session.completed" ||
    event.type === "checkout.session.async_payment_succeeded"
  ) {
    const session = event.data.object as Stripe.Checkout.Session;
    // checkout.session.completed also fires for delayed payment methods before the money
    // clears; that one is fulfilled on async_payment_succeeded instead of erroring here.
    if (event.type === "checkout.session.completed" && session.payment_status === "unpaid") {
      return { received: true as const, fulfilled: false as const };
    }
    // Other products on the same Stripe account are acknowledged, not retried forever.
    const fulfilled = await fulfillCheckoutSessionByMetadata(session.id);
    return { received: true as const, fulfilled };
  }

  return { received: true as const, fulfilled: false as const };
}

export const createNewcomersCheckoutSession = createServerFn({ method: "POST" })
  .inputValidator((i: unknown) => CheckoutSessionInput.parse(i))
  .handler(async ({ data }) => {
    if (!isPaidNewcomersClassName(data.className)) {
      throw new Error("This class does not require the paid checkout flow.");
    }

    assertSameSiteRedirects(data.successUrl, data.cancelUrl);
    const stripe = await getStripeClient();
    const params = buildNewcomersCheckoutSessionParams(data);
    const checkoutSession = await stripe.checkout.sessions.create(params);

    if (!checkoutSession.url) {
      throw new Error("Stripe did not return a Checkout URL.");
    }

    return {
      id: checkoutSession.id,
      url: checkoutSession.url,
      metadata: params.metadata as NewcomersCheckoutMetadata,
    };
  });

export const completeNewcomersCheckoutBooking = createServerFn({ method: "POST" })
  .inputValidator((i: unknown) => CompleteCheckoutInput.parse(i))
  .handler(async ({ data }) => {
    const result = await fulfillNewcomersCheckoutSession(data.checkoutSessionId, data);
    return result;
  });

export const createBengaluruCheckoutSession = createServerFn({ method: "POST" })
  .inputValidator((i: unknown) => CheckoutSessionInput.parse(i))
  .handler(async ({ data }) => {
    if (!isBengaluruLocation(data.homeLocationId)) {
      throw new Error("This location does not use the Bengaluru intro pack checkout flow.");
    }

    assertSameSiteRedirects(data.successUrl, data.cancelUrl);
    const stripe = await getStripeClient();
    const params = buildBengaluruCheckoutSessionParams(data);
    const checkoutSession = await stripe.checkout.sessions.create(params);

    if (!checkoutSession.url) {
      throw new Error("Stripe did not return a Checkout URL.");
    }

    return {
      id: checkoutSession.id,
      url: checkoutSession.url,
      metadata: params.metadata as BengaluruCheckoutMetadata,
    };
  });

export const completeBengaluruCheckoutBooking = createServerFn({ method: "POST" })
  .inputValidator((i: unknown) => CompleteCheckoutInput.parse(i))
  .handler(async ({ data }) => {
    const result = await fulfillBengaluruCheckoutSession(data.checkoutSessionId, data);
    return result;
  });
