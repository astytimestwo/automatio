import { z } from 'zod';

/**
 * A framework-neutral description of how to find an element.
 *
 * Healed locators are stored in this form (never as a Playwright selector string) so
 * that a Puppeteer adapter can resolve the same cache file.
 */
export const LocatorDescriptor = z.discriminatedUnion('by', [
  z.strictObject({
    by: z.literal('testid'),
    /** Attribute that carries the test id, e.g. `data-testid`. */
    attr: z.string().min(1),
    value: z.string(),
  }),
  z.strictObject({
    by: z.literal('role'),
    role: z.string().min(1),
    name: z.string().optional(),
    /** Exact accessible-name match. Healed locators always set this. */
    exact: z.boolean().optional(),
    /** Set to `false` to skip disabled twins of the same control. */
    disabled: z.boolean().optional(),
  }),
  z.strictObject({ by: z.literal('label'), text: z.string().min(1), exact: z.boolean().optional() }),
  z.strictObject({ by: z.literal('placeholder'), text: z.string().min(1), exact: z.boolean().optional() }),
  z.strictObject({ by: z.literal('text'), text: z.string().min(1), exact: z.boolean().optional() }),
  z.strictObject({ by: z.literal('css'), value: z.string().min(1) }),
  /**
   * Only valid inside a scope that is a table row: the cell under the column whose
   * header text is `header`. Survives column reordering.
   */
  z.strictObject({ by: z.literal('column'), header: z.string().min(1) }),
  /**
   * Only valid inside a scope: the element that directly follows the element whose
   * text is exactly `label`, e.g. the `<dd>` after `<dt>Amount</dt>`.
   */
  z.strictObject({ by: z.literal('labelled'), label: z.string().min(1) }),
]);
export type LocatorDescriptor = z.infer<typeof LocatorDescriptor>;

/** What a step author may pass: a selector string in their framework's dialect, or a descriptor. */
export const AuthoredTarget = z.union([z.string().min(1), LocatorDescriptor]);
export type AuthoredTarget = z.infer<typeof AuthoredTarget>;

/** Short human-readable form, used in the UI, the CLI reporter and error messages. */
export function describeLocator(target: AuthoredTarget): string {
  if (typeof target === 'string') return target;
  switch (target.by) {
    case 'testid':
      return `[${target.attr}="${target.value}"]`;
    case 'role': {
      const name = target.name === undefined ? '' : ` "${target.name}"`;
      const flags = target.disabled === false ? ' (enabled)' : '';
      return `role=${target.role}${name}${flags}`;
    }
    case 'label':
      return `label "${target.text}"`;
    case 'placeholder':
      return `placeholder "${target.text}"`;
    case 'text':
      return `text "${target.text}"`;
    case 'css':
      return target.value;
    case 'column':
      return `column "${target.header}"`;
    case 'labelled':
      return `value after "${target.label}"`;
  }
}

/** Durability rank used when ordering candidates: lower is more durable. */
export function durabilityRank(locator: LocatorDescriptor): number {
  switch (locator.by) {
    case 'testid':
      return 0;
    case 'role':
      return 1;
    case 'label':
      return 2;
    case 'placeholder':
      return 3;
    case 'column':
    case 'labelled':
      return 3;
    case 'text':
      return 4;
    case 'css':
      return 5;
  }
}
