import { describe, expect, it } from "vitest";
import { isSupportedZenVersion, parseZenVersion } from "../src/versions.js";

describe("Zen version policy", () => {
  it("accepts the verified 1.24 line", () => {
    expect(isSupportedZenVersion("1.24b")).toBe(true);
    expect(isSupportedZenVersion("1.24b_20261029123729/20261029123729")).toBe(true);
    expect(isSupportedZenVersion("1.24.0")).toBe(true);
  });

  it("rejects versions outside >=1.24b <1.25", () => {
    expect(isSupportedZenVersion("1.23b")).toBe(false);
    expect(isSupportedZenVersion("1.25b")).toBe(false);
    expect(isSupportedZenVersion("2.24")).toBe(false);
    expect(isSupportedZenVersion(null)).toBe(false);
  });

  it("parses beta suffix and patch", () => {
    expect(parseZenVersion("1.24.3b")).toMatchObject({
      major: 1,
      minor: 24,
      patch: 3,
      beta: true,
    });
  });
});
