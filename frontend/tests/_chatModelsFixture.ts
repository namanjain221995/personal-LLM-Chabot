/**
 * GET /chat/models exactly as docs/ALT-MODEL.md §3.1 shows it, shared by the
 * model-picker tests. Not a test file itself (the include pattern is
 * `*.test.ts(x)`), so importing it registers no tests.
 */

export const CONTRACT_MODELS = {
  default: 'techsara-35b',
  models: [
    {
      id: 'techsara-35b',
      label: 'TechSara 3.6',
      description: 'Fastest. 1M context.',
      default_effort: 'fast',
      efforts: [
        { id: 'fast', label: 'Instant', description: 'Answers right away' },
        { id: 'think', label: 'Thinking', description: 'Thinks before answering' },
        { id: 'max', label: 'Max', description: 'Longest thinking, checks its work' },
      ],
    },
    {
      id: 'techsara4-35b',
      label: 'TechSara 4',
      description: 'Newest model. Adjustable thinking.',
      default_effort: 'off',
      efforts: [
        { id: 'off', label: 'Instant', description: 'Answers right away' },
        { id: 'low', label: 'Low', description: 'A little thinking' },
        { id: 'high', label: 'High', description: 'For most tasks' },
        { id: 'xhigh', label: 'Extra high', description: 'For hard problems' },
      ],
    },
  ],
};

