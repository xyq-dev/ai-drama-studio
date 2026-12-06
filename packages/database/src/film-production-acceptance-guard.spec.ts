import { describe, expect, it, vi } from "vitest";
import { filmAcceptanceTarget, verifyEmptyFilmAcceptanceDatabase } from "./film-production-acceptance-guard";
const name = "ads_film_acceptance_guard01", url = `postgresql://postgres@127.0.0.1:5432/${name}`;
const authorized = { FILM_ACCEPTANCE_AUTHORIZED: "true", FILM_ACCEPTANCE_DATABASE_NAME: name, FILM_ACCEPTANCE_DATABASE_URL: url };
describe("film acceptance database guard", () => {
  it("refuses implicit, remote and production-variable targets before connecting", () => {
    for (const env of [{}, { ...authorized, FILM_ACCEPTANCE_AUTHORIZED: "false" }, { ...authorized, FILM_ACCEPTANCE_DATABASE_URL: url.replace("127.0.0.1", "db.production.example") },
      { ...authorized, DATABASE_URL: url }, { ...authorized, FILM_ACCEPTANCE_DATABASE_URL: `${url}?options=anything` }]) expect(() => filmAcceptanceTarget(env)).toThrow();
    expect(filmAcceptanceTarget(authorized)).toEqual({ url, name });
  });
  it("checks actual database identity and empty objects before any migration", async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ name }] }).mockResolvedValueOnce({ rows: [{ total: 0 }] });
    await expect(verifyEmptyFilmAcceptanceDatabase({ query }, name)).resolves.toBeUndefined();
    expect(query.mock.calls.every(([sql]) => String(sql).startsWith("SELECT"))).toBe(true);
    await expect(verifyEmptyFilmAcceptanceDatabase({ query: vi.fn(async () => ({ rows: [{ name: "business" }] })) }, name)).rejects.toThrow(/wrong database/);
    await expect(verifyEmptyFilmAcceptanceDatabase({ query: vi.fn().mockResolvedValueOnce({ rows: [{ name }] }).mockResolvedValueOnce({ rows: [{ total: 1 }] }) }, name)).rejects.toThrow(/empty/);
  });
});
