/**
 * WireSavedViewsBar — the saved-capture-profiles bar of the wire panel
 * (the Wireshark profile selector, extracted for the size ceiling).
 *
 * A saved view (wireSavedViews.ts) is a NAME + the URL filter clauses; applying
 * one writes its clauses back into the URL (the parent owns the params), so a
 * profile is deep-linkable and shareable via the address bar. Saving captures
 * the CURRENT clauses; deleting is per-name. Presentational: all state is the
 * parent's params + the localStorage list this component loads once and keeps
 * in sync through the pure helpers.
 *
 * The list starts collapsed: one "Vues" button opens the chooser. The bar
 * renders nothing when there are no saved views AND the current view is empty
 * (nothing to save) — the panel stays clean for a fresh capture.
 */

import { useEffect, useState, type JSX } from "react";
import {
  clausesFromParams,
  isValidViewName,
  loadSavedViews,
  removeView,
  upsertView,
  type SavedView,
} from "./wireSavedViews";

export default function WireSavedViewsBar({
  params,
  onApply,
}: {
  /** The live URL params (read to capture the current clauses). */
  params: URLSearchParams;
  /** Apply a preset: the parent writes its clauses into the URL (one update). */
  onApply: (clauses: SavedView["clauses"]) => void;
}): JSX.Element | null {
  const [views, setViews] = useState<SavedView[]>(() => loadSavedViews());
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState("");
  const [notice, setNotice] = useState<string | null>(null);

  // Reload when the dropdown opens: another tab may have saved since mount.
  useEffect(() => {
    if (open) setViews(loadSavedViews());
  }, [open]);

  const current = clausesFromParams(params);
  const nameTaken = views.some((v) => v.name === name.trim());

  if (!open && views.length === 0) {
    // Still offer the bar: the operator may want to save the CURRENT view even
    // with no preset on file. Only a fully-closed bar with nothing saved AND
    // nothing to capture hides (a preset of zero clauses saves nothing).
    if (Object.keys(current).length === 0) return null;
  }

  const onSave = (): void => {
    const trimmed = name.trim();
    if (!isValidViewName(trimmed)) {
      setNotice("nom invalide (1-60 caracteres)");
      return;
    }
    if (!hasAnyClause(current)) {
      setNotice("aucun filtre actif a sauvegarder");
      return;
    }
    setViews(upsertView(views, { name: trimmed, clauses: current }));
    setNotice(nameTaken ? `vue « ${trimmed} » remplacee` : `vue « ${trimmed} » sauvegardee`);
    setName("");
  };

  return (
    <div className="wire-views-bar" data-testid="wire-views-bar">
      <button
        type="button"
        className="proxy-mode-btn"
        data-testid="wire-views-toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        Vues {views.length > 0 ? `(${views.length})` : ""}
      </button>
      {open && (
        <span className="wire-views-body">
          <select
            className="proxy-filter-input"
            data-testid="wire-views-list"
            value={picked}
            onChange={(e) => {
              setPicked(e.target.value);
              const target = views.find((v) => v.name === e.target.value);
              if (target === undefined) return;
              onApply(target.clauses);
              setOpen(false);
              setNotice(null);
            }}
          >
            <option value="">appliquer une vue…</option>
            {views.map((v) => (
              <option key={v.name} value={v.name}>
                {v.name}
              </option>
            ))}
          </select>
          <input
            className="proxy-filter-input"
            type="text"
            data-testid="wire-views-name"
            placeholder="nom de la vue courante"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setNotice(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") onSave();
            }}
          />
          <button
            type="button"
            className="proxy-export"
            data-testid="wire-views-save"
            onClick={onSave}
          >
            Sauvegarder
          </button>
          <button
            type="button"
            className="proxy-export"
            data-testid="wire-views-delete"
            disabled={views.length === 0}
            onClick={() => {
              if (!picked) {
                setNotice("choisir une vue a supprimer");
                return;
              }
              setViews(removeView(views, picked));
              setNotice(`vue « ${picked} » supprimee`);
              setPicked("");
            }}
          >
            Supprimer
          </button>
          {notice !== null && (
            <span className="wire-views-notice" data-testid="wire-views-notice">
              {notice}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

function hasAnyClause(clauses: SavedView["clauses"]): boolean {
  return Object.keys(clauses).length > 0;
}
