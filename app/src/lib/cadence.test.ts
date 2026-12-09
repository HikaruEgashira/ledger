import { expect, it } from "bun:test";
import { cadenceMs, profile } from "./cadence.ts";

const TZ = "Asia/Tokyo";
const at = (iso: string) => Date.parse(iso);
// 20 messages at 15:00 JST on a Wednesday, nothing else.
const busy = profile(Array.from({ length: 20 }, () => at("2026-12-09T06:00:00Z")), TZ);

it("polls at the base interval in the busy hour and slows to the cap in silent hours", () => {
  expect(cadenceMs(busy, at("2026-12-09T06:10:00Z"), TZ, 60_000, 1_800_000)).toBe(60_000);
  expect(cadenceMs(busy, at("2026-12-09T18:00:00Z"), TZ, 60_000, 1_800_000)).toBe(1_800_000);
  expect(cadenceMs(busy, at("2026-12-12T06:00:00Z"), TZ, 60_000, 1_800_000)).toBe(1_800_000); // Saturday
});

it("neighbouring hours sit in between", () => {
  const ms = cadenceMs(busy, at("2026-12-09T07:00:00Z"), TZ, 60_000, 1_800_000);
  expect(ms).toBeGreaterThan(60_000);
  expect(ms).toBeLessThan(1_800_000);
});

it("an empty history keeps the base interval", () => {
  expect(cadenceMs(profile([], TZ), at("2026-12-09T18:00:00Z"), TZ, 60_000, 1_800_000)).toBe(60_000);
});
