/**
 * wireSavedViews tests (R16-adjacent unit coverage): pure core — clause
 * extraction, name validation, upsert/remove semantics, corrupt-storage
 * degradation. Storage is faked with a minimal stub (jsdom has localStorage,
 * but the tests pin the try/catch contract explicitly).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  clausesFromParams,
  hasClauses,
  isValidViewName,
  loadSavedViews,
  removeView,
  saveSavedViews,
  upsertView,
} from "./wireSavedViews";

describe("wireSavedViews (pure core)", () => {
  it("extracts only the saved-view keys that are present", () => {
    const params = new URLSearchParams(
      "host=api.openai.com&df=l8.tool+contains+%22delete%22&colors=red%3Astatus+%3E%3D+500&source=wire",
    );
    const clauses = clausesFromParams(params);
    expect(clauses).toEqual({
      host: "api.openai.com",
      df: 'l8.tool contains "delete"',
      colors: "red:status >= 500",
    });
    // Page-owned keys (source) are never captured.
    expect("source" in clauses).toBe(false);
  });

  it("rejects empty/oversized/control-char names", () => {
    expect(isValidViewName("")).toBe(false);
    expect(isValidViewName("   ")).toBe(false);
    expect(isValidViewName("handoff-echecs")).toBe(true);
    expect(isValidViewName("x".repeat(61))).toBe(false);
    expect(isValidViewName("bad\nname")).toBe(false);
  });

  it("hasClauses is false for an empty preset", () => {
    expect(hasClauses({ name: "vide", clauses: {} })).toBe(false);
    expect(hasClauses({ name: "plein", clauses: { host: "h" } })).toBe(true);
  });

  it("upsert replaces by name keeping position, appends otherwise", () => {
    const a = { name: "a", clauses: { host: "h1" } };
    const b = { name: "b", clauses: { status: "500" } };
    const list = upsertView([a], b);
    expect(list.map((v) => v.name)).toEqual(["a", "b"]);
    const replaced = upsertView(list, { name: "a", clauses: { host: "h2" } });
    expect(replaced.map((v) => v.name)).toEqual(["a", "b"]);
    expect(replaced[0].clauses.host).toBe("h2");
  });

  it("removeView drops only the named view", () => {
    const list = [
      { name: "a", clauses: { host: "h1" } },
      { name: "b", clauses: { status: "500" } },
    ];
    expect(removeView(list, "a").map((v) => v.name)).toEqual(["b"]);
    expect(removeView(list, "absent")).toHaveLength(2);
  });
});

describe("wireSavedViews (storage degradation)", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("round-trips views through storage", () => {
    const saved = upsertView(loadSavedViews(), {
      name: "handoff-echecs",
      clauses: { df: 'l9.accepted == 0', colors: "red:status >= 500" },
    });
    expect(saved).toHaveLength(1);
    expect(loadSavedViews()).toEqual(saved);
  });

  it("degrades to [] on corrupt JSON instead of throwing", () => {
    window.localStorage.setItem("wire.saved-views.v1", "{not json");
    expect(loadSavedViews()).toEqual([]);
  });

  it("skips malformed entries and empty presets when loading", () => {
    window.localStorage.setItem(
      "wire.saved-views.v1",
      JSON.stringify([
        { name: "ok", clauses: { host: "h" } },
        { name: "", clauses: { host: "h" } }, // invalid name
        { name: "noclauses", clauses: {} }, // empty preset
        "junk", // not an object
        { name: "ok2", clauses: { df: 42, host: "h2" } }, // non-string clause value dropped
      ]),
    );
    const views = loadSavedViews();
    expect(views.map((v) => v.name)).toEqual(["ok", "ok2"]);
    expect(views[1].clauses).toEqual({ host: "h2" });
  });

  it("save survives a throwing localStorage (degrades to in-memory)", () => {
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    const saved = saveSavedViews([{ name: "a", clauses: { host: "h" } }]);
    expect(saved).toHaveLength(1); // the in-memory list is returned unchanged
  });
});
