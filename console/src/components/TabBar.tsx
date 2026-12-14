/**
 * TabBar -- the shared underline-style tab bar used by the console pages
 * (Agents, Red-team, Campagnes, Serveurs, Runs detail, run modals).
 *
 * One component instead of the three near-identical tab bars that used to be
 * copy-pasted with three different class systems (`agents-tab`, `run-tab`,
 * `runs-tab`). A11y: full tablist keyboard contract (Left/Right/Home/End move
 * selection, roving tabindex, Enter/Space activates) implemented against
 * `role="tab"` buttons -- the pages render the matching panels below, so only
 * the bar itself lives here.
 *
 * Presentational + controlled: the caller owns the active key and the change
 * callback. Rendering `role="tabpanel"` stays at the call site because each
 * page wraps its panels differently (notes, CLI mirror, conditional sections).
 */

import { useRef } from "react";

export interface TabEntry<K extends string> {
  key: K;
  label: string;
  /** Optional testid suffix; defaults to the key. */
  testid?: string;
}

interface TabBarProps<K extends string> {
  tabs: ReadonlyArray<TabEntry<K>>;
  active: K;
  onChange: (key: K) => void;
  /** Accessible name of the tablist (and of each tab panel is caller-side). */
  ariaLabel?: string;
}

const TAB_BAR_CLASS = "tabbar";
const TAB_CLASS = "tabbar-tab";
const TAB_ACTIVE_CLASS = "tabbar-tab-active";

export default function TabBar<K extends string>({
  tabs,
  active,
  onChange,
  ariaLabel,
}: TabBarProps<K>): JSX.Element {
  const barRef = useRef<HTMLDivElement | null>(null);

  /** Roving focus helper: focus the tab at `nextIndex` and mark it as the
   *  sequential-stop target. The active tab keeps tabindex=0 so a screen
   *  reader landing on the list announces the selected tab first. */
  function focusTab(index: number): void {
    const buttons = barRef.current?.querySelectorAll<HTMLButtonElement>(
      `.${TAB_CLASS}`,
    );
    if (!buttons || buttons.length === 0) {
      return;
    }
    const clamped = Math.max(0, Math.min(index, buttons.length - 1));
    buttons[clamped].focus();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    const currentIndex = tabs.findIndex((t) => t.key === active);
    let next: number | null = null;
    switch (event.key) {
      case "ArrowRight":
        next = (currentIndex + 1) % tabs.length;
        break;
      case "ArrowLeft":
        next = (currentIndex - 1 + tabs.length) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const nextKey = tabs[next]?.key;
    if (nextKey !== undefined && nextKey !== active) {
      onChange(nextKey);
    }
    focusTab(next);
  }

  return (
    <div
      ref={barRef}
      className={TAB_BAR_CLASS}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
    >
      {tabs.map((t) => {
        const isActive = t.key === active;
        return (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={isActive}
            tabIndex={isActive ? 0 : -1}
            data-testid={t.testid ?? `tabbar-tab-${t.key}`}
            className={isActive ? `${TAB_CLASS} ${TAB_ACTIVE_CLASS}` : TAB_CLASS}
            onClick={() => onChange(t.key)}
          >
            {t.label}
          </button>
        );
      })}
    </div>
  );
}
