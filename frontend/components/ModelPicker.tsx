'use client';

/**
 * The composer's model and thinking-effort controls (docs/ALT-MODEL.md §5).
 *
 * Both are driven by GET /chat/models (lib/chatModels.ts): which models
 * exist, what they are called, which levels each has and what each level
 * does. Nothing here names a model or a level. With one model in the list the
 * model pill is not rendered and the effort pill offers that model's levels —
 * the composer as it was before a second model existed; while the list has
 * not arrived, or could not be read, that is today's Fast / Think / Max.
 *
 * Effort is shown as discrete stops as well as a word: one bar per thinking
 * level, filled up to the chosen one, so "Instant" is all hollow and the top
 * level all full. The same glyph leads each row of the menu, which makes the
 * ladder readable at a glance and the pill's state legible before the label
 * is read. Changing level fills or empties the bars one after another
 * (transform only, globals.css `.effort-stops`).
 */

import { useRef } from 'react';
import {
  resolveSelection,
  selectEffort,
  selectModel,
  useChatModels,
  type ChatModel,
} from '@/lib/chatModels';
import type { ChatPrefs } from '@/lib/prefs';
import { PillMenu, type PillMenuSection } from './PillMenu';

export { MENU_VIEWPORT_GUTTER_PX, menuShiftIntoViewport } from './PillMenu';

/** Bar heights run from this to 12 px, the cap height of the pill's text. */
const STOP_MIN_PX = 4;
const STOP_RANGE_PX = 8;
/** Delay between neighbouring bars as they fill or empty. */
const STOP_STAGGER_MS = 40;

/**
 * One bar per THINKING level (the first level thinks not at all), `level`
 * of them filled. Decorative: the level's name is always beside it.
 */
export function EffortStops({ level, count }: { level: number; count: number }) {
  const bars = count - 1;
  if (bars < 1) return null;
  return (
    <span aria-hidden className="effort-stops" data-level={level}>
      {Array.from({ length: bars }, (_, i) => {
        const on = i < level;
        return (
          <span
            key={i}
            className="effort-stops__bar"
            style={{ height: `${Math.round(STOP_MIN_PX + (STOP_RANGE_PX * (i + 1)) / bars)}px` }}
          >
            <span
              className="effort-stops__fill"
              data-on={on ? 'true' : 'false'}
              // Fill bottom-up, left to right; empty right to left.
              style={{ transitionDelay: `${(on ? i : bars - 1 - i) * STOP_STAGGER_MS}ms` }}
            />
          </span>
        );
      })}
    </span>
  );
}

/**
 * The pill's text, which rises into place when it CHANGES — not when the
 * composer first paints, where motion would only be noise.
 */
function SwapLabel({ id, text, className }: { id: string; text: string; className?: string }) {
  const first = useRef(id);
  return (
    <span
      key={id}
      className={`${id === first.current ? '' : 'pill-swap'} ${className ?? ''}`}
    >
      {text}
    </span>
  );
}

function modelSection(
  models: ChatModel[],
  value: string,
  onSelect: (id: string) => void,
): PillMenuSection {
  return {
    id: 'model',
    label: 'Model',
    options: models.map((m) => ({ id: m.id, label: m.label, description: m.description })),
    value,
    onSelect,
  };
}

function effortSection(
  model: ChatModel,
  effortId: string,
  onSelect: (id: string) => void,
): PillMenuSection {
  const count = model.efforts.length;
  return {
    id: 'effort',
    label: 'Effort',
    header: 'How hard should it work?',
    options: model.efforts.map((e, i) => ({
      id: e.id,
      label: e.label,
      description: e.description,
      leading: <EffortStops level={i} count={count} />,
    })),
    value: effortId,
    onSelect,
  };
}

function effortIndex(model: ChatModel, effortId: string): number {
  return Math.max(
    0,
    model.efforts.findIndex((e) => e.id === effortId),
  );
}

export function ModelPicker({
  models,
  value,
  onSelect,
  className,
}: {
  models: ChatModel[];
  value: string;
  onSelect: (id: string) => void;
  className?: string;
}) {
  const current = models.find((m) => m.id === value) ?? models[0];
  return (
    <PillMenu
      className={`pill-appear ${className ?? ''}`}
      label={`Model: ${current.label}`}
      title="Choose the model that answers"
      menuLabel="Model"
      trigger={
        <SwapLabel
          id={current.id}
          text={current.label}
          // A label the server makes long must not push Send along the row.
          className="inline-block min-w-0 max-w-[8.5rem] truncate"
        />
      }
      sections={[modelSection(models, current.id, onSelect)]}
    />
  );
}

export function EffortPicker({
  model,
  effortId,
  onSelect,
  className,
}: {
  model: ChatModel;
  effortId: string;
  onSelect: (id: string) => void;
  className?: string;
}) {
  const index = effortIndex(model, effortId);
  const effort = model.efforts[index];
  return (
    <PillMenu
      className={className}
      label={`Effort: ${effort.label}`}
      title="Choose how much work the model does"
      menuLabel="Effort"
      trigger={
        <>
          <EffortStops level={index} count={model.efforts.length} />
          <SwapLabel id={`${model.id}/${effort.id}`} text={effort.label} className="inline-block" />
        </>
      }
      sections={[effortSection(model, effort.id, onSelect)]}
    />
  );
}

/**
 * The phone form: ONE pill for both choices. Measured at 375 px, the row
 * leaves 224 px right of "+" and the context meter; dictation and Send take
 * 87 of them, and the two separate pills want 233 — so they wrapped onto a
 * second line the moment the model list arrived, growing the composer 40 px
 * upward under the reader's thumb. This pill shows the level as stops and the
 * model by name, with no chevron (113 px for "TechSara 3.6", which fits from
 * 360 px; with the chevron it wrapped at 360), and by stops alone under
 * 360 px. Its menu holds both: the models first, which stay open when one is
 * chosen because the levels below them change, then the levels, which close
 * it.
 */
export function CompactModelPicker({
  models,
  model,
  effortId,
  onSelectModel,
  onSelectEffort,
  className,
}: {
  models: ChatModel[];
  model: ChatModel;
  effortId: string;
  onSelectModel: (id: string) => void;
  onSelectEffort: (id: string) => void;
  className?: string;
}) {
  const index = effortIndex(model, effortId);
  const effort = model.efforts[index];
  return (
    <PillMenu
      className={`pill-appear ${className ?? ''}`}
      label={`Model and effort: ${model.label}, ${effort.label}`}
      title="Choose the model and how hard it works"
      menuLabel="Model and effort"
      chevron={false}
      trigger={
        <>
          <EffortStops level={index} count={model.efforts.length} />
          <SwapLabel
            id={model.id}
            text={model.label}
            className="inline-block min-w-0 max-w-[6rem] truncate max-[359px]:hidden"
          />
        </>
      }
      sections={[
        { ...modelSection(models, model.id, onSelectModel), header: 'Model', keepOpen: true },
        effortSection(model, effort.id, onSelectEffort),
      ]}
    />
  );
}

/**
 * Both choices, as the composer row holds them. With one model: the effort
 * pill alone, as before. With several: from `sm` up a model pill and an
 * effort pill; below it the single CompactModelPicker. Which form shows is
 * CSS (`max-sm:hidden` / `sm:hidden`), so server and client render the same
 * markup and nothing waits on a media query. The pills sit in the
 * right-aligned group, so a model control appearing when the list arrives
 * takes free space on its left and moves nothing else.
 */
export function ComposerModelControls({
  prefs,
  onPrefsChange,
}: {
  prefs: ChatPrefs;
  onPrefsChange: (next: ChatPrefs) => void;
}) {
  const catalog = useChatModels({ load: true });
  const selection = resolveSelection(catalog, prefs);
  const several = catalog.models.length > 1;
  const chooseModel = (id: string) => {
    if (id !== selection.model.id) onPrefsChange(selectModel(catalog, prefs, id));
  };
  const chooseEffort = (id: string) => {
    if (id !== selection.effort.id) onPrefsChange(selectEffort(catalog, prefs, id));
  };
  return (
    <>
      {several && (
        <ModelPicker
          className="max-sm:hidden"
          models={catalog.models}
          value={selection.model.id}
          onSelect={chooseModel}
        />
      )}
      {selection.model.efforts.length > 1 && (
        <EffortPicker
          className={several ? 'max-sm:hidden' : undefined}
          model={selection.model}
          effortId={selection.effort.id}
          onSelect={chooseEffort}
        />
      )}
      {several && (
        <CompactModelPicker
          className="sm:hidden"
          models={catalog.models}
          model={selection.model}
          effortId={selection.effort.id}
          onSelectModel={chooseModel}
          onSelectEffort={chooseEffort}
        />
      )}
    </>
  );
}
