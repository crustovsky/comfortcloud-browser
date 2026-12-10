import { describe, expect, it } from "vitest";
import { apiHeaders, apiKey, stamp } from "../worker/panasonic";

describe("stamp", () => {
  it("is UTC without the T, to the second", () => {
    expect(stamp(new Date("2026-01-02T03:04:05.678Z"))).toBe("2026-01-02 03:04:05");
  });
});

describe("apiKey", () => {
  // Reference value from the Python implementation in wpatrik14/aioaquarea.
  it("matches the reference implementation", async () => {
    expect(await apiKey("2026-01-02 03:04:05", "tok")).toBe("fb58a20fecfcfe1b93865c11237604526b97c1b4efcb4cd6a88cca1d21cacd46cd4");
  });
  it("is 64 hex characters with cfc after the ninth", async () => {
    const key = await apiKey("2026-06-30 12:00:00", "another token");
    expect(key).toHaveLength(67);
    expect(key.slice(9, 12)).toBe("cfc");
  });
});

describe("apiHeaders", () => {
  it("hashes the same timestamp it sends", async () => {
    const h = await apiHeaders("tok", "5.1.0", "client", new Date("2026-01-02T03:04:05Z"));
    expect(h["x-app-timestamp"]).toBe("2026-01-02 03:04:05");
    expect(h["x-cfc-api-key"]).toBe(await apiKey("2026-01-02 03:04:05", "tok"));
    expect(h["x-client-id"]).toBe("client");
    expect(h["x-user-authorization-v2"]).toBe("Bearer tok");
  });
  it("leaves the client id out when there is none yet", async () => {
    expect("x-client-id" in (await apiHeaders("tok", "5.1.0"))).toBe(false);
  });
});
