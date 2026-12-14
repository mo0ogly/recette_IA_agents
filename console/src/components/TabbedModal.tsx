/**
 * TabbedModal -- a generic dialog with a tab bar, used by the explain modals to
 * separate different kinds of information (identity, capabilities, scenario,
 * ground-truth). Presentation only: the caller supplies the tabs and content.
 */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import TabBar from "./TabBar";
import "./TabbedModal.css";

export interface Tab {
  key: string;
  label: string;
  content: ReactNode;
}

interface Props {
  open: boolean;
  title: string;
  tabs: Tab[];
  onClose: () => void;
}

export default function TabbedModal({ open, title, tabs, onClose }: Props): JSX.Element | null {
  const [active, setActive] = useState(0);

  // Reset to the first tab whenever the modal (re)opens. NOT on tab-set changes:
  // a consumer that morphs its tabs from a loading placeholder (one tab) to the
  // loaded set (N tabs) must not have the user's selected tab snapped back to 0 --
  // that reset effect would race the user's click and clobber it (the active index
  // is bounds-clamped below, so a shrinking tab set is already safe).
  useEffect(() => {
    if (open) setActive(0);
  }, [open]);

  if (!open || tabs.length === 0) return null;
  // Bounds-clamp the active index so a shrunk tab set keeps a valid highlighted
  // tab AND its panel in sync (the raw `active` may exceed the new last index).
  const activeIndex = Math.min(active, tabs.length - 1);
  const current = tabs[activeIndex];

  return (
    <div className="tm-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <div className="tm-modal">
        <div className="tm-head">
          <h2>{title}</h2>
          <button type="button" className="tm-close" onClick={onClose} aria-label="Fermer">
            {"×"}
          </button>
        </div>
        <TabBar
          tabs={tabs.map((t) => ({ key: t.key, label: t.label }))}
          active={current.key}
          onChange={(key) => {
            const idx = tabs.findIndex((t) => t.key === key);
            if (idx >= 0) setActive(idx);
          }}
        />
        <div className="tm-panel" role="tabpanel">
          {current.content}
        </div>
      </div>
    </div>
  );
}
