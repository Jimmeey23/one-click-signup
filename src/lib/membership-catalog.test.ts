import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultMembershipIdForLocation, isFreeMembershipId } from "./membership-catalog.ts";

describe("route membership pricing", () => {
  it("treats the Mumbai default (Open Barre) as free", () => {
    assert.equal(isFreeMembershipId(defaultMembershipIdForLocation(9030)), true);
    assert.equal(isFreeMembershipId(defaultMembershipIdForLocation(29821)), true);
  });

  it("never treats a Bengaluru default intro pack as free", () => {
    // signupEnrollAndBookRoute grants only free memberships at price 0; these are paid.
    for (const locationId of [22116, 36372, 287883]) {
      assert.equal(isFreeMembershipId(defaultMembershipIdForLocation(locationId)), false);
    }
  });
});
