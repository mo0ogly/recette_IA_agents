/**
 * WireSavedViewsBar contract test (R16): with a fixture of localStorage views,
 * the bar renders, applying a preset emits its clauses, saving captures the
 * current URL clauses, and the bar hides when there is nothing to save.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import WireSavedViewsBar from "./WireSavedViewsBar";
import type { SavedView } from "./wireSavedViews";

const STORAGE_KEY = "wire.saved-views.v1";

function paramsOf(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

const SEED: SavedView[] = [
  { name: "handoff-echecs", clauses: { df: 'l9.accepted == 0', colors: "red:status >= 500" } },
];

describe("WireSavedViewsBar (R16 contract)", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("hides entirely when no views are saved and the URL has no clauses", () => {
    const { container } = render(
      <WireSavedViewsBar params={paramsOf("")} onApply={() => {}} />,
    );
    expect(container.querySelector(".wire-views-bar")).toBeNull();
  });

  it("shows the bar when the current URL carries clauses (saveable)", () => {
    render(
      <WireSavedViewsBar params={paramsOf("host=api.openai.com")} onApply={() => {}} />,
    );
    expect(screen.getByTestId("wire-views-bar")).toBeInTheDocument();
  });

  it("saves the current clauses under a name and persists them", () => {
    const { rerender } = render(
      <WireSavedViewsBar params={paramsOf("host=api.openai.com&df=l9.kind+%3D%3D+handoff")} onApply={() => {}} />,
    );
    fireEvent.click(screen.getByTestId("wire-views-toggle"));
    fireEvent.change(screen.getByTestId("wire-views-name"), { target: { value: "triage" } });
    fireEvent.click(screen.getByTestId("wire-views-save"));
    expect(screen.getByTestId("wire-views-notice").textContent).toContain("sauvegardee");
    const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "[]");
    expect((stored as SavedView[]).map((v) => v.name)).toEqual(["triage"]);
    // Re-render with fresh props: the saved list is picked up on open.
    rerender(
      <WireSavedViewsBar params={paramsOf("")} onApply={() => {}} />,
    );
    expect(screen.getByTestId("wire-views-toggle").textContent).toContain("(1)");
  });

  it("applies a saved preset through onApply and refuses an invalid name", () => {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(SEED));
    const onApply = vi.fn();
    render(<WireSavedViewsBar params={paramsOf("")} onApply={onApply} />);
    fireEvent.click(screen.getByTestId("wire-views-toggle"));
    const list = screen.getByTestId("wire-views-list") as HTMLSelectElement;
    fireEvent.change(list, { target: { value: "handoff-echecs" } });
    expect(onApply).toHaveBeenCalledWith(SEED[0].clauses);

    // Applying closes the chooser; reopen to exercise the invalid-name path.
    fireEvent.click(screen.getByTestId("wire-views-toggle"));
    // An invalid name is refused with a notice (no storage write).
    fireEvent.change(screen.getByTestId("wire-views-name"), { target: { value: "   " } });
    fireEvent.click(screen.getByTestId("wire-views-save"));
    expect(screen.getByTestId("wire-views-notice").textContent).toContain("nom invalide");
  });
});
