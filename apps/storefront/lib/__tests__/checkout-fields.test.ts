import { describe, expect, it } from "vitest";
import { resolveCheckoutFields } from "../checkout-fields";
describe("resolveCheckoutFields", () => {
  it("inherit keeps website/general config", () => {
    expect(resolveCheckoutFields({ districtEnabled: true, districtRequired: true, thanaEnabled: false, thanaRequired: true }, undefined))
      .toEqual({ districtEnabled: true, districtRequired: true, thanaEnabled: false, thanaRequired: false, couponDefaultExpanded: false, notesDefaultExpanded: false });
  });
  it("per-landing off/optional/required override", () => {
    expect(resolveCheckoutFields({ districtRequired: true, thanaRequired: true }, { district: "optional", thana: "off" }))
      .toEqual({ districtEnabled: true, districtRequired: false, thanaEnabled: false, thanaRequired: false, couponDefaultExpanded: false, notesDefaultExpanded: false });
    expect(resolveCheckoutFields({ districtEnabled: false, thanaEnabled: false }, { district: "required", thana: "required" }))
      .toEqual({ districtEnabled: true, districtRequired: true, thanaEnabled: true, thanaRequired: true, couponDefaultExpanded: false, notesDefaultExpanded: false });
  });
  it("district off hides thana; junk mode inherits", () => {
    expect(resolveCheckoutFields({}, { district: "off", thana: "required" }).thanaEnabled).toBe(false);
    expect(resolveCheckoutFields({ districtRequired: true }, { district: "junk" as any }).districtRequired).toBe(true);
  });
});

describe("coupon/notes default expanded", () => {
  it("website default, landing override wins, absent = collapsed", () => {
    expect(resolveCheckoutFields({}, null).couponDefaultExpanded).toBe(false);
    expect(resolveCheckoutFields({ couponDefaultExpanded: true }, null).couponDefaultExpanded).toBe(true);
    expect(resolveCheckoutFields({ couponDefaultExpanded: true }, { coupon: "collapsed" }).couponDefaultExpanded).toBe(false);
    expect(resolveCheckoutFields({ notesDefaultExpanded: false }, { notes: "expanded" }).notesDefaultExpanded).toBe(true);
    expect(resolveCheckoutFields({ notesDefaultExpanded: true }, { notes: "inherit" }).notesDefaultExpanded).toBe(true);
  });
});
