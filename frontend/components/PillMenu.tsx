'use client';

/**
 * A pill in the composer row that opens a small menu of choices, one of them
 * current (a tick). The model control and the thinking-effort control are both
 * one of these (components/ModelPicker.tsx), so they open, move, choose and
 * close the same way, and the same way the "+" menu does:
 *
 *   - the trigger is a button: Enter / Space / click toggle, ArrowUp or
 *     ArrowDown open it;
 *   - focus lands on the CURRENT choice, arrows move round the list, Home /
 *     End jump, Enter / Space choose (lib/conversationMenu.ts menuKeyAction);
 *   - Escape closes and gives focus back to the pill, without reaching
 *     ChatApp's window-level "Escape stops the answer"; Tab closes and lets
 *     focus move on; a pointer anywhere else closes;
 *   - choices are `menuitemradio` with `aria-checked`, like the effort menu
 *     this replaces.
 *
 * A menu may hold more than one SECTION, each its own `role="group"` with its
 * own current choice; the arrows run through all of them in order. On a phone
 * the model and the effort share one pill this way (ModelPicker.tsx), because
 * two pills plus dictation and Send do not fit one row at 375 px. A section
 * marked `keepOpen` leaves the menu open when chosen from — choosing a model
 * changes the levels listed below it, which is the next thing to choose.
 *
 * Motion is opacity and transform only (globals.css `.pill-menu`): the menu
 * rises from the pill and settles back into it. It stays mounted for the
 * ~120 ms of its exit — inert and hidden from assistive technology from the
 * first frame, so to everything but the eye it is closed at once — and with
 * prefers-reduced-motion it is removed at once instead.
 */

import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import { menuKeyAction } from '@/lib/conversationMenu';
import { IconCheck, IconChevronDown } from './icons';

/** The least room a composer menu keeps from either edge of the viewport. */
export const MENU_VIEWPORT_GUTTER_PX = 12;

/**
 * How far to move a menu right so its left edge clears the viewport gutter —
 * 0 when it already fits. A menu with no box (not laid out) is left alone.
 *
 * The menus hang LEFTWARD from their pill's right edge, and on a phone that
 * edge can sit ~250 px from the left of the screen, so a 288 px menu started
 * 11–41 px off-screen (fe audit 2026-09-13).
 */
export function menuShiftIntoViewport(
  rect: { left: number; width: number },
  gutter = MENU_VIEWPORT_GUTTER_PX,
): number {
  if (rect.width <= 0) return 0;
  return rect.left < gutter ? Math.round(gutter - rect.left) : 0;
}

export interface PillMenuOption {
  id: string;
  label: string;
  description?: string;
  /** Drawn before the label — an effort's level glyph, for one. */
  leading?: ReactNode;
}

export interface PillMenuSection {
  id: string;
  /** The group's accessible name (several sections only). */
  label: string;
  /** A short line above the section's choices, for sighted readers. */
  header?: string;
  options: PillMenuOption[];
  /** The current choice, ticked. */
  value: string;
  onSelect: (id: string) => void;
  /** Choosing here leaves the menu open (and focus on the choice). */
  keepOpen?: boolean;
}

type Phase = 'closed' | 'open' | 'closing';

/**
 * The exit animation runs 120 ms; `animationend` normally ends it. This is
 * the backstop for an environment where that event never fires (a tab in the
 * background, a test DOM), so a closed menu can never stay mounted.
 */
const EXIT_BACKSTOP_MS = 200;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function PillMenu({
  label,
  title,
  trigger,
  menuLabel,
  sections,
  className,
  chevron = true,
}: {
  /** The pill's accessible name; it includes the visible text. */
  label: string;
  title?: string;
  /** What the pill shows; the chevron is added here. */
  trigger: ReactNode;
  menuLabel: string;
  sections: PillMenuSection[];
  className?: string;
  /** The open/closed chevron; the phone pill gives its width to the label. */
  chevron?: boolean;
}) {
  const [phase, setPhase] = useState<Phase>('closed');
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // Decided when the menu opens, not on every render while it is open: the
  // composer re-renders on every streamed token, and re-reading it then would
  // pull focus back to the current row under someone's arrow keys.
  const focusOnOpen = useRef(0);
  const open = phase === 'open';
  // Every choice in order, across sections: what the arrow keys walk.
  const flat = sections.flatMap((section, s) =>
    section.options.map((option) => ({ section: s, option })),
  );

  const close = useCallback((returnFocus: boolean) => {
    setPhase((p) => (p === 'open' ? (prefersReducedMotion() ? 'closed' : 'closing') : p));
    if (returnFocus) triggerRef.current?.focus();
  }, []);

  function openMenu() {
    focusOnOpen.current = Math.max(
      0,
      flat.findIndex(({ section, option }) => option.id === sections[section].value),
    );
    setPhase('open');
  }

  // Keep the menu on screen: measured before paint and nudged right by
  // exactly the overshoot. The shift sits on the OUTER box; the animation
  // runs on the inner one, so the two transforms never fight.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    menu.style.transform = '';
    const shift = menuShiftIntoViewport(menu.getBoundingClientRect());
    if (shift > 0) menu.style.transform = `translateX(${shift}px)`;
  }, [open]);

  // Focus never entering a role=menu strands keyboard and screen-reader
  // users, so the current choice takes it — the row the tick is on.
  useEffect(() => {
    if (!open) return;
    itemRefs.current[focusOnOpen.current]?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (!rootRef.current?.contains(e.target as Node)) close(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        // Consume it: while streaming, ChatApp maps a bare Escape to "stop
        // generating" — closing this menu must not also kill the answer.
        e.preventDefault();
        e.stopPropagation();
        close(true);
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, close]);

  useEffect(() => {
    if (phase !== 'closing') return;
    const timer = window.setTimeout(() => setPhase('closed'), EXIT_BACKSTOP_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  function pick(section: PillMenuSection, id: string) {
    if (!section.keepOpen) close(true);
    section.onSelect(id);
  }

  function onItemKeyDown(e: ReactKeyboardEvent, index: number) {
    // The document listener owns Escape (it also has to stop the event).
    if (e.key === 'Escape') return;
    const action = menuKeyAction(e.key, index, flat.length);
    if (!action) return;
    if (action.kind === 'close') {
      // Tab: put the menu away but let focus go where Tab sends it.
      close(false);
      return;
    }
    if (action.kind === 'move') {
      e.preventDefault();
      itemRefs.current[action.index]?.focus();
    }
    // 'activate': Enter and Space reach the focused button's own click.
  }

  return (
    <div ref={rootRef} className={`relative min-w-0 ${className ?? ''}`}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => (open ? close(true) : openMenu())}
        onKeyDown={(e) => {
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            openMenu();
          }
        }}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={title}
        className="inline-flex max-w-full items-center gap-1 rounded-full border border-border px-2.5 py-1 text-xs font-medium text-muted transition-colors duration-ts hover:bg-surface-2 hover:text-ink aria-expanded:bg-surface-2 aria-expanded:text-ink max-sm:py-1.5"
      >
        {trigger}
        {chevron && (
          <IconChevronDown
            size={20}
            className={`shrink-0 transition-transform duration-ts ${open ? 'rotate-180' : ''}`}
          />
        )}
      </button>

      {phase !== 'closed' && (
        <div
          ref={menuRef}
          role="menu"
          aria-label={menuLabel}
          aria-hidden={phase === 'closing' ? true : undefined}
          inert={phase === 'closing' ? true : undefined}
          // right-0: the pills sit at the RIGHT end of the controls row, so
          // the menu grows leftward or it would clip past the composer's edge.
          // max-w: never wider than the viewport less both gutters.
          className="absolute bottom-full right-0 z-30 mb-2 w-[288px] max-w-[calc(100vw-24px)]"
        >
          <div
            data-state={open ? 'open' : 'closed'}
            onAnimationEnd={(e) => {
              if (phase === 'closing' && e.target === e.currentTarget) setPhase('closed');
            }}
            className="pill-menu rounded-ts border border-border bg-surface p-1 shadow-xl"
          >
            {sections.map((section, s) => {
              const rows = section.options.map((option) => {
                const i = flat.findIndex(
                  (f) => f.section === s && f.option.id === option.id,
                );
                const checked = option.id === section.value;
                return (
                  <button
                    key={option.id}
                    ref={(el) => {
                      itemRefs.current[i] = el;
                    }}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    tabIndex={-1}
                    onClick={() => pick(section, option.id)}
                    onKeyDown={(e) => onItemKeyDown(e, i)}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-ts hover:bg-surface-2 focus-visible:bg-surface-2 focus-visible:outline-offset-[-2px]"
                  >
                    {option.leading && (
                      <span
                        aria-hidden
                        className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center text-muted"
                      >
                        {option.leading}
                      </span>
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium text-ink">{option.label}</span>
                      {option.description && (
                        <span className="mt-0.5 block text-xs text-muted">
                          {option.description}
                        </span>
                      )}
                    </span>
                    <span
                      aria-hidden
                      className="mt-[3px] flex h-4 w-4 shrink-0 items-center justify-center text-accent"
                    >
                      {checked && (
                        <span className="pill-check inline-flex">
                          <IconCheck size={14} />
                        </span>
                      )}
                    </span>
                  </button>
                );
              });
              const header = section.header && (
                <div
                  aria-hidden
                  className="px-2.5 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-wide text-faint"
                >
                  {section.header}
                </div>
              );
              // One section: the rows sit straight in the menu, as the effort
              // menu always had them. Several: each is a labelled group, with
              // a hairline between them.
              if (sections.length === 1) {
                return (
                  <Fragment key={section.id}>
                    {header}
                    {rows}
                  </Fragment>
                );
              }
              return (
                <div
                  key={section.id}
                  role="group"
                  aria-label={section.label}
                  className={s > 0 ? 'mt-1 border-t border-border pt-1' : undefined}
                >
                  {header}
                  {rows}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
