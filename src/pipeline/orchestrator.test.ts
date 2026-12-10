import { describe, expect, it } from "vitest";
import {
  calculateSplitParts,
  calculateSplitPartsForConstraints,
  effectiveSplitThreshold,
} from "./orchestrator.js";

describe("calculateSplitParts", () => {
  it("does not over-split exact multiples", () => {
    expect(calculateSplitParts(1200, 600)).toBe(2);
  });

  it("rounds up when there is a remainder", () => {
    expect(calculateSplitParts(1201, 600)).toBe(3);
  });

  it("returns at least one part", () => {
    expect(calculateSplitParts(1, 600)).toBe(1);
  });
});

describe("calculateSplitPartsForConstraints", () => {
  it("uses the duration split count when it is larger", () => {
    expect(calculateSplitPartsForConstraints(1800, 600, 10, 100)).toBe(3);
  });

  it("uses the backend size split count when it is larger", () => {
    expect(calculateSplitPartsForConstraints(300, 600, 250, 100)).toBe(3);
  });

  it("returns one part when no constraint is exceeded", () => {
    expect(calculateSplitPartsForConstraints(300, 600, 50, 100)).toBe(1);
  });
});

describe("effectiveSplitThreshold", () => {
  it("keeps the pipeline default when the backend declares no limit", () => {
    expect(effectiveSplitThreshold(undefined, undefined)).toBe(1200);
  });

  it("lets an explicit threshold win", () => {
    expect(effectiveSplitThreshold(900, undefined)).toBe(900);
    expect(effectiveSplitThreshold(900, 86400)).toBe(900);
  });

  it("uses the backend's own limit by default and caps a larger request", () => {
    expect(effectiveSplitThreshold(undefined, 86400)).toBe(86400);
    expect(effectiveSplitThreshold(7200, 1800)).toBe(1800);
  });
});
