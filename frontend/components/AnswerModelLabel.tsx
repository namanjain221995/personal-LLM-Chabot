'use client';

/**
 * Which model wrote an answer (docs/ALT-MODEL.md §5), said quietly at the end
 * of the answer's action row: the model's label in the faint ink, its level
 * in the tooltip.
 *
 * Read from `meta.answer_model`, which the SERVER writes, so a reload or
 * another device says the same; the id is turned into a label through the
 * model list. Nothing renders when the answer does not say, when the list no
 * longer names that model, or when only one model is offered (then there is
 * no choice to report). This never asks for the list itself — an answer also
 * renders on the signed-out share page — it shows what the composer loaded.
 */

import {
  answerEffortLabel,
  answerModelLabel,
  useChatModels,
} from '@/lib/chatModels';
import type { Meta } from '@/lib/types';

export function AnswerModelLabel({ meta }: { meta: Meta | undefined }) {
  const catalog = useChatModels();
  const label = answerModelLabel(catalog, meta?.answer_model);
  if (!label) return null;
  // The default model's level is `effort`; any other model's is
  // `reasoning_effort` (§3.2), and the server also derives an `effort` for it.
  const level = answerEffortLabel(
    catalog,
    meta?.answer_model,
    meta?.reasoning_effort ?? meta?.effort,
  );
  return (
    <span
      data-testid="answer-model"
      title={level ? `Answered by ${label} (${level})` : `Answered by ${label}`}
      className="ml-1.5 min-w-0 truncate text-xs text-faint"
    >
      <span className="sr-only">Answered by </span>
      {label}
    </span>
  );
}
