import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildMembershipCheckoutRequest,
  buildNewcomersMembershipCheckoutRequest,
  buildCompatibleMembershipsRequest,
  findCompatibleBoughtMembershipId,
  getSchedulePriceDisplay,
  isPaidNewcomersClassName,
  membershipIdForClassName,
  MOMENCE_STRIPE_LINK_CUSTOM_PAYMENT_METHOD_ID,
  NEWCOMERS_2_FOR_1_PRICE_INR,
  BENGALURU_PLASH_PILATES_LOCATION_ID,
  BENGALURU_LAVELLE_ROAD_LOCATION_ID,
  BENGALURU_PLASH_PILATES_MEMBERSHIP_ID,
  bengaluruIntroChargePriceInrForLocation,
  bengaluruIntroMembershipIdForLocation,
  momenceHomeLocationIdForLocation,
} from "./momence-booking.helpers.ts";

describe("Momence booking helpers", () => {
  it("maps Plash Pilates to Lavelle Road for Momence home-location payloads", () => {
    assert.equal(
      momenceHomeLocationIdForLocation(BENGALURU_PLASH_PILATES_LOCATION_ID),
      BENGALURU_LAVELLE_ROAD_LOCATION_ID,
    );
  });

  it("builds the host checkout compatible-memberships request for a session", () => {
    const request = buildCompatibleMembershipsRequest({
      memberId: 27473761,
      sessionId: 15525,
      homeLocationId: 9030,
    });

    assert.equal(request.path, "/host/checkout/compatible-memberships");
    assert.deepEqual(request.body, {
      memberId: 27473761,
      homeLocationId: 9030,
      items: [{ id: "1", type: "session", sessionId: 15525 }],
    });
  });

  it("finds a compatible bought Open Barre membership from the nested response shape", () => {
    const boughtMembershipId = findCompatibleBoughtMembershipId(
      {
        items: [
          {
            boughtMembership: {
              id: 111,
              membership: { id: 12345 },
            },
          },
          {
            boughtMembership: {
              id: 222,
              membership: { id: 33609 },
            },
            incompatibility: "session-bought-membership-usage-limit-reached",
          },
          {
            boughtMembership: {
              id: 333,
              membership: { id: 33609 },
            },
          },
        ],
      },
      33609,
    );

    assert.equal(boughtMembershipId, 333);
  });

  it("detects powerCycle and StrengthLab classes that require the newcomers membership", () => {
    assert.equal(isPaidNewcomersClassName("powerCycle"), true);
    assert.equal(isPaidNewcomersClassName("45 Min Spin Express"), true);
    assert.equal(isPaidNewcomersClassName("StrengthLab"), true);
    assert.equal(isPaidNewcomersClassName("Strength Lab Push"), true);
    assert.equal(isPaidNewcomersClassName("Barre 57"), false);
    assert.equal(isPaidNewcomersClassName("Studio FIT"), false);
    assert.equal(isPaidNewcomersClassName("Studio Back Body Blaze"), false);
    assert.equal(isPaidNewcomersClassName("Studio Back Body Blaze Express"), false);
    assert.equal(membershipIdForClassName("powerCycle"), 240932);
    assert.equal(membershipIdForClassName("Strength Lab Push"), 240932);
    assert.equal(membershipIdForClassName("Barre 57"), 33609);
  });

  it("builds schedule price display with free Open Barre and half-off newcomers pricing", () => {
    assert.deepEqual(getSchedulePriceDisplay("Barre 57"), {
      originalPriceInCurrency: "1850",
      bookingPriceInCurrency: "0",
      label: "Open Barre trial",
      slashOriginalPrice: true,
    });

    // Displayed price is pre-tax; 5% GST is only added on the Stripe checkout page (1850 -> 1943).
    assert.deepEqual(getSchedulePriceDisplay("powerCycle"), {
      originalPriceInCurrency: null,
      bookingPriceInCurrency: "1850",
      label: "Newcomers 2 for 1",
      slashOriginalPrice: false,
    });

    assert.deepEqual(getSchedulePriceDisplay("Strength Lab Push"), {
      originalPriceInCurrency: null,
      bookingPriceInCurrency: "1850",
      label: "Newcomers 2 for 1",
      slashOriginalPrice: false,
    });
  });

  it("uses the Plash Pilates Single Class Package without a discount", () => {
    assert.equal(
      bengaluruIntroMembershipIdForLocation(BENGALURU_PLASH_PILATES_LOCATION_ID),
      BENGALURU_PLASH_PILATES_MEMBERSHIP_ID,
    );
    assert.equal(
      bengaluruIntroChargePriceInrForLocation(BENGALURU_PLASH_PILATES_LOCATION_ID),
      "1260",
    );
    assert.deepEqual(getSchedulePriceDisplay("Barre", BENGALURU_PLASH_PILATES_LOCATION_ID), {
      originalPriceInCurrency: null,
      bookingPriceInCurrency: "1200",
      label: "Plash Pilates Single Class",
      slashOriginalPrice: false,
    });
  });

  it("builds the paid membership checkout request using Momence custom payment", () => {
    assert.equal(NEWCOMERS_2_FOR_1_PRICE_INR, "1850");

    const request = buildMembershipCheckoutRequest({
      memberId: 27473761,
      homeLocationId: 9030,
      membershipId: 240932,
      attemptedPriceInCurrency: NEWCOMERS_2_FOR_1_PRICE_INR,
      paymentMethodType: "custom",
      customPaymentMethodId: 9876,
    });

    assert.equal(request.path, "/host/checkout");
    assert.deepEqual(request.body, {
      memberId: 27473761,
      homeLocationId: 9030,
      items: [
        {
          id: "1",
          type: "subscription",
          membershipId: 240932,
          attemptedPriceInCurrency: "1850",
        },
      ],
      paymentMethods: [{ id: "1", type: "custom", customPaymentMethodId: 9876 }],
    });
  });

  it("builds the paid newcomers membership checkout request with Momence custom payment", () => {
    const request = buildNewcomersMembershipCheckoutRequest({
      memberId: 27473761,
      homeLocationId: 9030,
    });

    assert.equal(MOMENCE_STRIPE_LINK_CUSTOM_PAYMENT_METHOD_ID, 4578);
    assert.equal(request.path, "/host/checkout");
    assert.deepEqual(request.body, {
      memberId: 27473761,
      homeLocationId: 9030,
      items: [
        {
          id: "1",
          type: "subscription",
          membershipId: 240932,
          attemptedPriceInCurrency: "1850",
        },
      ],
      paymentMethods: [{ id: "1", type: "custom", customPaymentMethodId: 4578 }],
    });
  });

  it("finds a compatible bought paid newcomers membership from the nested response shape", () => {
    const boughtMembershipId = findCompatibleBoughtMembershipId(
      {
        items: [
          {
            boughtMembership: {
              id: 111,
              membership: { id: 33609 },
            },
          },
          {
            boughtMembership: {
              id: 222,
              membership: { id: 240932 },
            },
            incompatibility: "session-bought-membership-usage-limit-reached",
          },
          {
            boughtMembership: {
              id: 333,
              membership: { id: 240932 },
            },
          },
        ],
      },
      240932,
    );

    assert.equal(boughtMembershipId, 333);
  });
});
