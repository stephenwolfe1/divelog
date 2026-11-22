import { describe, expect, it } from "vitest";
import { Fmt, meaningfulName, mostCommon, parseTags, placeLines } from "../src/fmt";

describe("Fmt", () => {
  const m = new Fmt("metric"), i = new Fmt("imperial");

  it("formats depth and temperature in both unit systems", () => {
    expect(m.depth(18.44)).toBe("18.4 m");
    expect(i.depth(18.44)).toBe("60 ft");
    expect(m.temp(27.5)).toBe("27.5°C");
    expect(i.temp(27.5)).toBe("82°F");
    expect(m.depth(null)).toBe("–");
    expect(new Fmt(undefined).units).toBe("metric");
  });

  it("formats durations", () => {
    expect(m.minutes(52)).toBe("52 min");
    expect(m.minutes(50.5)).toBe("50 min");
    expect(m.minutes(51.5)).toBe("52 min");
    expect(m.minutes(75)).toBe("1h 15m");
    expect(m.minutes(3000)).toBe("2.1 days");
  });

  it("names gases", () => {
    expect(m.gas(21)).toBe("Air");
    expect(m.gas(32)).toBe("EAN32");
    expect(m.gas(18, 45)).toBe("Tx 18/45");
    expect(m.gas(null)).toBe("–");
  });

  it("formats Garmin local times", () => {
    expect(m.date("2024-03-01 09:05:00")).toBe("Mar 01, 2024");
    expect(m.date("2024-03-01 09:05:00", "time")).toBe("09:05");
    expect(m.date("2024-03-01 09:05:00", "long")).toBe("Friday, March 01, 2024 at 09:05");
    expect(m.date(null)).toBe("–");
  });
});

describe("helpers", () => {
  it("normalises tags", () => {
    expect(parseTags("Wreck, night ,#turtle; wreck,  big   fish")).toEqual(["wreck", "night", "turtle", "big fish"]);
    expect(parseTags(null)).toEqual([]);
  });

  it("ignores generic Garmin names", () => {
    expect(meaningfulName("Single-Gas Dive")).toBeNull();
    expect(meaningfulName("Salt Pier")).toBe("Salt Pier");
  });

  it("builds title and subtitle without repeats", () => {
    expect(placeLines({ site: "1000 Steps", area: "Kralendijk", geo_region: "Bonaire", geo_country: "Caribbean Netherlands" }))
      .toEqual(["1000 Steps", "Kralendijk, Bonaire, Caribbean Netherlands"]);
    expect(placeLines({ place: "Bonaire", area: "Bonaire" })).toEqual(["Bonaire", null]);
  });

  it("counts like Counter.most_common", () => {
    expect(mostCommon(["b", "a", "b", "c", "a", "b"], 2)).toEqual([["b", 3], ["a", 2]]);
  });
});
