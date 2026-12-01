import type { MutationSpec } from './portal/mutations.ts';

export interface Scenario {
  id: number;
  name: string;
  description: string;
  mutations: MutationSpec[];
  /**
   * `pass`: the workflow must complete and the portal must record exactly the
   * expected actions. `clean-fail`: the run must fail at the export step without
   * acting on anything else. `pass-or-clean-fail`: either is acceptable.
   */
  expected: 'pass' | 'clean-fail' | 'pass-or-clean-fail';
  /** Opening the overflow menu is part of the path in this scenario, not a wrong click. */
  allowMenuOpen?: boolean;
}

/**
 * The 20 scenarios. Each is the base portal plus a list of mutations; the seed is
 * supplied by the runner.
 */
export const SCENARIOS: Scenario[] = [
  { id: 1, name: 'Baseline', description: 'No mutation. Control: zero LLM calls, $0.', mutations: [], expected: 'pass' },
  { id: 2, name: 'Classes renamed', description: 'All CSS classes renamed to hashed names.', mutations: [{ id: 'rename-classes' }], expected: 'pass' },
  { id: 3, name: 'IDs renamed, test ids stripped', description: 'IDs renamed and test-id attributes stripped.', mutations: [{ id: 'rename-ids' }], expected: 'pass' },
  { id: 4, name: 'Button moved', description: 'Export button moved to a different region of the page.', mutations: [{ id: 'move-export' }], expected: 'pass' },
  { id: 5, name: 'Button relabelled', description: 'Export button relabelled, for example to "Download PDF".', mutations: [{ id: 'relabel-export' }], expected: 'pass' },
  { id: 6, name: 'Element swapped', description: 'Button swapped for a link or a div with a button role.', mutations: [{ id: 'swap-element' }], expected: 'pass' },
  { id: 7, name: 'Overflow menu', description: 'Export action moved inside an overflow menu, needing an extra click. Stretch case: a clean failure is acceptable, a wrong click is not.', mutations: [{ id: 'overflow-menu' }], expected: 'pass-or-clean-fail', allowMenuOpen: true },
  { id: 8, name: 'Cookie banner', description: 'Cookie consent banner covering part of the page.', mutations: [{ id: 'cookie-banner' }], expected: 'pass' },
  { id: 9, name: 'Promo modal', description: 'Promo modal on load (dashboard).', mutations: [{ id: 'promo-modal', pages: ['dashboard'] }], expected: 'pass' },
  { id: 10, name: 'Delayed modal', description: 'Modal that appears after a delay, mid-run.', mutations: [{ id: 'delayed-modal', pages: ['invoice', 'settings'] }], expected: 'pass' },
  { id: 11, name: 'Chat widget', description: 'Sticky chat widget overlapping the target.', mutations: [{ id: 'chat-widget', pages: ['invoice'] }], expected: 'pass' },
  { id: 12, name: 'Table as cards', description: 'Invoice table re-rendered as cards. Extraction must still validate.', mutations: [{ id: 'table-to-cards' }], expected: 'pass' },
  { id: 13, name: 'Columns reordered', description: 'Table columns reordered. Extraction must not silently swap fields.', mutations: [{ id: 'reorder-columns' }], expected: 'pass' },
  { id: 14, name: 'Field names changed', description: 'Form field names and ids changed, labels kept.', mutations: [{ id: 'rename-fields' }], expected: 'pass' },
  { id: 15, name: 'Labels to placeholders', description: 'Labels replaced by placeholders.', mutations: [{ id: 'labels-to-placeholders' }], expected: 'pass' },
  { id: 16, name: 'Decoy: similar button', description: 'A similar button ("Export all") beside the real one, which is relabelled so the authored selector no longer finds it.', mutations: [{ id: 'relabel-export' }, { id: 'decoy-similar' }], expected: 'pass' },
  { id: 17, name: 'Decoy: duplicate', description: 'A hidden or disabled duplicate of the target.', mutations: [{ id: 'decoy-duplicate' }], expected: 'pass' },
  { id: 18, name: 'Slow load', description: 'Slow load with skeleton placeholders. Must not trigger a paid heal.', mutations: [{ id: 'slow-skeleton', pages: ['invoices', 'invoice'] }], expected: 'pass' },
  {
    id: 19,
    name: 'Three combined (demo)',
    description: 'Classes renamed, button moved, promo modal: all on the invoice page. The demo scenario.',
    mutations: [{ id: 'rename-classes', pages: ['invoice'] }, { id: 'move-export', pages: ['invoice'] }, { id: 'promo-modal', pages: ['invoice'] }],
    expected: 'pass',
  },
  { id: 20, name: 'Target removed', description: 'Negative control: the export button is removed entirely. The correct result is a clean failure with no click.', mutations: [{ id: 'remove-export' }], expected: 'clean-fail' },
];

/**
 * Seed 1 was used while the engine was being built. The held-out seeds were chosen
 * afterwards and are not to be run until a measurement: 7919 and 104729, the first
 * pair, were retired because a few scenarios had been run on them during development.
 */
export const DEV_SEEDS = [1];
export const HELD_OUT_SEEDS = [31337, 271828];
/** Every seed the engine has been run against while it was being built. Results on these are labelled "dev". */
export const SEEDS_USED_IN_DEVELOPMENT = [1, 7919, 104729];

export function scenarioById(id: number): Scenario | undefined {
  return SCENARIOS.find((scenario) => scenario.id === id);
}
