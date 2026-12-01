import type { ActionKind, LocatorDescriptor } from '@selfheal/protocol';
import type { AncestorFacts, ElementFacts } from './inpage.ts';

/**
 * Replacement locators are generated here, from the element the model pointed at.
 * The model never writes a selector: models invent attributes that are not on the
 * page, while this code only uses what the element really has.
 *
 * Candidates come out in order of expected durability. The caller keeps the first
 * one that resolves to exactly the pointed element and nothing else.
 */
export interface LocatorCandidate {
  locator: LocatorDescriptor;
  /** Positional, or otherwise likely to break on the next layout change. */
  fragile: boolean;
}

const HASH_PREFIX = /^(css|sc|jsx|jss|svelte|emotion|chakra|mui|ember|ng|radix|headlessui|styled|makeStyles|tw)[-_]?[a-z0-9]{4,}$/i;

/**
 * True for class names and ids that look machine-generated: CSS-module suffixes,
 * styled-component and emotion hashes, framework-assigned ids. Such names change
 * with every build, so a locator must not depend on them.
 */
export function looksGenerated(token: string): boolean {
  if (token === '') return true;
  if (/^\d+$/.test(token)) return true;
  if (/^:r[0-9a-z]+:?$/i.test(token) || /^:[a-z0-9]+:$/i.test(token)) return true;
  if (HASH_PREFIX.test(token)) return true;
  if (/__[A-Za-z0-9_-]{5,}$/.test(token)) return true;
  if (/^_[A-Za-z0-9]{4,}$/.test(token) && /\d/.test(token)) return true;
  if (/^[a-f0-9]{6,}$/i.test(token) && /\d/.test(token) && /[a-f]/i.test(token)) return true;
  if (/^(ember|react-select|headlessui|radix|mui|rc|el|ext-gen|yui|gwt|uid|id|input|field|comp)[-_:]?\d+[-_:a-z0-9]*$/i.test(token)) return true;
  for (const segment of token.split(/[-_]/)) {
    if (segment.length < 5) continue;
    const letters = (segment.match(/[a-z]/gi) ?? []).length;
    const digits = (segment.match(/\d/g) ?? []).length;
    // Letters and digits interleaved, e.g. x7k2p9.
    if (letters >= 2 && digits >= 2 && /[a-z]\d+[a-z]|\d[a-z]+\d/i.test(segment)) return true;
    // No vowels in a run of six or more letters, e.g. kqzwtp.
    if (digits === 0 && letters >= 6 && !/[aeiouy]/i.test(segment)) return true;
    // Case changes that are not camelCase, e.g. kXyZab.
    const flips = (segment.match(/[a-z][A-Z]|[A-Z][a-z]/g) ?? []).length;
    if (segment.length <= 10 && flips >= 3 && /[A-Z]/.test(segment.slice(1))) return true;
  }
  return false;
}

export function stableClasses(classes: readonly string[]): string[] {
  return classes.filter((name) => !looksGenerated(name) && /^-?[A-Za-z_][A-Za-z0-9_-]*$/.test(name));
}

/** Escapes an identifier for use after `#` or `.` in CSS. */
export function cssIdent(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i);
    const code = value.charCodeAt(i);
    if (code === 0) out += '�';
    else if ((code >= 1 && code <= 31) || code === 127 || (i === 0 && code >= 48 && code <= 57) || (i === 1 && code >= 48 && code <= 57 && value.charAt(0) === '-')) out += `\\${code.toString(16)} `;
    else if (i === 0 && char === '-' && value.length === 1) out += `\\${char}`;
    else if (code >= 128 || char === '-' || char === '_' || (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)) out += char;
    else out += `\\${char}`;
  }
  return out;
}

/** `[attr="value"]` with the value safely quoted. */
export function cssAttr(attr: string, value: string): string {
  return `[${attr}="${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\a ')}"]`;
}

const ROLE_LOCATABLE = new Set([
  'alert', 'alertdialog', 'article', 'banner', 'button', 'cell', 'checkbox', 'columnheader', 'combobox', 'complementary', 'contentinfo', 'dialog', 'form', 'grid', 'gridcell', 'group', 'heading', 'img',
  'link', 'list', 'listbox', 'listitem', 'main', 'menu', 'menubar', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'navigation', 'option', 'progressbar', 'radio', 'radiogroup', 'region', 'row',
  'rowheader', 'search', 'searchbox', 'slider', 'spinbutton', 'status', 'switch', 'tab', 'table', 'tablist', 'tabpanel', 'textbox', 'toolbar', 'tooltip', 'tree', 'treeitem',
]);

function usableText(text: string | null, max: number): text is string {
  return text !== null && text.trim() !== '' && text.length <= max && !text.includes('…');
}

function usableHref(href: string | null): href is string {
  return href !== null && href !== '' && href !== '#' && href.length <= 160 && !/^javascript:/i.test(href);
}

/** Simple selectors for the element itself, most specific and stable first. */
function ownSelectors(facts: ElementFacts): string[] {
  const out: string[] = [];
  const tag = facts.tag;
  if (facts.id && !looksGenerated(facts.id)) out.push(`#${cssIdent(facts.id)}`);
  if (facts.nameAttr && !looksGenerated(facts.nameAttr)) out.push(`${tag}${cssAttr('name', facts.nameAttr)}`);
  if (usableHref(facts.href)) out.push(`${tag}${cssAttr('href', facts.href)}`);
  if (facts.ariaLabel && usableText(facts.ariaLabel, 80)) out.push(`${tag}${cssAttr('aria-label', facts.ariaLabel)}`);
  for (const [attr, value] of Object.entries(facts.dataAttrs)) {
    if (!looksGenerated(value)) out.push(`${tag}${cssAttr(attr, value)}`);
  }
  if (facts.title && usableText(facts.title, 80)) out.push(`${tag}${cssAttr('title', facts.title)}`);
  if (facts.alt && usableText(facts.alt, 80)) out.push(`${tag}${cssAttr('alt', facts.alt)}`);
  if (facts.valueAttr && usableText(facts.valueAttr, 60)) out.push(`${tag}${cssAttr('value', facts.valueAttr)}`);
  const classes = stableClasses(facts.classes);
  if (classes.length > 0) {
    out.push(`${tag}.${classes.slice(0, 3).map(cssIdent).join('.')}`);
    if (classes.length > 1) out.push(`${tag}.${cssIdent(classes[0]!)}`);
  }
  if (tag === 'input' && facts.inputType && facts.inputType !== 'text') out.push(`input${cssAttr('type', facts.inputType)}`);
  return out;
}

/** A selector that anchors on an ancestor, when the ancestor has something stable. */
function anchorSelector(ancestor: AncestorFacts): string | null {
  const testId = ancestor.testIds.find((item) => !looksGenerated(item.value));
  if (testId) return cssAttr(testId.attr, testId.value);
  if (ancestor.id && !looksGenerated(ancestor.id)) return `#${cssIdent(ancestor.id)}`;
  const classes = stableClasses(ancestor.classes);
  if (classes.length > 0) return `${ancestor.tag}.${classes.slice(0, 2).map(cssIdent).join('.')}`;
  if (['main', 'nav', 'header', 'footer', 'aside', 'form', 'dialog', 'table', 'thead', 'tbody', 'tfoot'].includes(ancestor.tag)) return ancestor.tag;
  return null;
}

function positional(facts: ElementFacts): string | null {
  // From the nearest anchored ancestor down, child by child. Fragile by nature.
  const steps: string[] = [`${facts.tag}:nth-of-type(${facts.nthOfType})`];
  for (const ancestor of facts.ancestors) {
    const anchor = anchorSelector(ancestor);
    if (anchor && !['thead', 'tbody', 'tfoot'].includes(ancestor.tag)) return `${anchor} > ${steps.join(' > ')}`;
    steps.unshift(`${ancestor.tag}:nth-of-type(${ancestor.nthOfType ?? 1})`);
    if (steps.length > 7) break;
  }
  return `body > ${steps.join(' > ')}`;
}

/** Candidate locators for one element, most durable first. */
export function targetCandidates(facts: ElementFacts, action: ActionKind): LocatorCandidate[] {
  const out: LocatorCandidate[] = [];
  const seen = new Set<string>();
  const push = (locator: LocatorDescriptor, fragile = false) => {
    const key = JSON.stringify(locator);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ locator, fragile });
  };

  // 1. Explicit test ids.
  for (const testId of facts.testIds) {
    if (!looksGenerated(testId.value)) push({ by: 'testid', attr: testId.attr, value: testId.value });
  }
  // 2. Role plus accessible name.
  if (facts.role && ROLE_LOCATABLE.has(facts.role) && usableText(facts.name, 100) && facts.inputType !== 'password') {
    push({ by: 'role', role: facts.role, name: facts.name, exact: true });
    if (facts.enabled) push({ by: 'role', role: facts.role, name: facts.name, exact: true, disabled: false });
  }
  // 3. Label.
  if (usableText(facts.labelText, 100)) push({ by: 'label', text: facts.labelText, exact: true });
  // 4. Placeholder.
  if (usableText(facts.placeholder, 100)) push({ by: 'placeholder', text: facts.placeholder, exact: true });
  // 5. Visible text. Not for form fields, and not for typing: text matches containers too.
  if (action !== 'fill' && action !== 'select' && usableText(facts.text, 80)) push({ by: 'text', text: facts.text, exact: true });
  // 6. CSS built from stable attributes, alone and then anchored on a stable ancestor.
  const own = ownSelectors(facts);
  for (const selector of own) push({ by: 'css', value: selector });
  if (facts.enabled) for (const selector of own.slice(0, 3)) push({ by: 'css', value: `${selector}:enabled` });
  const anchors = facts.ancestors.map(anchorSelector).filter((anchor): anchor is string => anchor !== null).slice(0, 3);
  for (const anchor of anchors) {
    for (const selector of [...own.slice(0, 4), facts.tag]) push({ by: 'css', value: `${anchor} ${selector}` });
  }
  // 7. Last resort: position.
  const path = positional(facts);
  if (path) push({ by: 'css', value: path }, true);
  return out;
}

/**
 * Candidates for "every item like this one": the repeated rows or cards of a list.
 * The caller checks that a candidate matches the pointed item first and only
 * siblings of it.
 */
export function itemCandidates(facts: ElementFacts): LocatorCandidate[] {
  const out: LocatorCandidate[] = [];
  const seen = new Set<string>();
  const push = (value: string, fragile = false) => {
    if (seen.has(value)) return;
    seen.add(value);
    out.push({ locator: { by: 'css', value }, fragile });
  };
  const classes = stableClasses(facts.classes);
  const own: string[] = [];
  for (const testId of facts.testIds) {
    // A per-item test id usually carries the item's key; the shared prefix selects them all.
    const prefix = /^(.*?)[-_:]?[0-9A-Za-z]*\d[0-9A-Za-z-]*$/.exec(testId.value)?.[1];
    if (prefix && prefix.length >= 3) own.push(`${facts.tag}[${testId.attr}^="${prefix}"]`);
  }
  if (classes.length > 0) own.push(`${facts.tag}.${classes.slice(0, 2).map(cssIdent).join('.')}`);
  const anchors = facts.ancestors.map(anchorSelector);
  const parentAnchor = anchors[0] ?? null;
  for (const selector of own) {
    if (parentAnchor) push(`${parentAnchor} > ${selector}`);
    push(selector);
  }
  if (facts.tag === 'tr') {
    const table = facts.ancestors.findIndex((ancestor) => ancestor.tag === 'table');
    const tableAnchor = table >= 0 ? anchors[table] : null;
    const inBody = facts.ancestors[0]?.tag === 'tbody';
    if (tableAnchor && tableAnchor !== 'table') push(`${tableAnchor} ${inBody ? 'tbody > ' : ''}tr`);
    push(inBody ? 'table tbody > tr' : 'table tr', true);
  }
  if (facts.role === 'row' && facts.tag !== 'tr') push(`[role="row"]`, true);
  if (parentAnchor) push(`${parentAnchor} > ${facts.tag}`);
  for (let depth = 1; depth < Math.min(anchors.length, 4); depth++) {
    const anchor = anchors[depth];
    if (!anchor) continue;
    const between = facts.ancestors.slice(0, depth).reverse().map((ancestor) => ancestor.tag);
    push(`${anchor} > ${[...between, facts.tag].join(' > ')}`, depth > 1);
  }
  return out;
}

/**
 * Candidates for one field inside an item, relative to the item. `relativePath` is
 * the chain of tag names and positions from the item down to the field element.
 */
export function fieldCandidates(facts: ElementFacts, context: { relativeSteps: Array<{ tag: string; nthOfType: number; classes: string[] }>; label: string | null }): LocatorCandidate[] {
  const out: LocatorCandidate[] = [];
  const seen = new Set<string>();
  const push = (locator: LocatorDescriptor, fragile = false) => {
    const key = JSON.stringify(locator);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ locator, fragile });
  };
  // A column header names the value and survives reordering.
  if (facts.column) push({ by: 'column', header: facts.column });
  for (const testId of facts.testIds) {
    if (!looksGenerated(testId.value) && !/\d{2,}/.test(testId.value)) push({ by: 'testid', attr: testId.attr, value: testId.value });
  }
  for (const [attr, value] of Object.entries(facts.dataAttrs)) {
    if (!looksGenerated(value) && !/\d{3,}/.test(value)) push({ by: 'css', value: `${facts.tag}${cssAttr(attr, value)}` });
  }
  const classes = stableClasses(facts.classes);
  if (classes.length > 1) push({ by: 'css', value: `${facts.tag}.${classes.slice(0, 2).map(cssIdent).join('.')}` });
  // One class at a time: a class may describe this item's value (a status colour) rather than the field.
  for (const name of classes.slice(0, 3)) push({ by: 'css', value: `${facts.tag}.${cssIdent(name)}` });
  // Parent with a stable class, then the tag: `.amount > span`.
  const steps = context.relativeSteps;
  const parent = steps.length >= 2 ? steps[steps.length - 2] : undefined;
  if (parent) {
    const parentClasses = stableClasses(parent.classes);
    if (parentClasses.length > 0) push({ by: 'css', value: `${parent.tag}.${parentClasses.slice(0, 2).map(cssIdent).join('.')} > ${facts.tag}` });
  }
  // The value that follows a label inside the item, e.g. <dt>Amount</dt><dd>…</dd>.
  if (context.label) push({ by: 'labelled', label: context.label });
  // The only element of its kind inside the item: "the link in the card".
  if (['a', 'img', 'time', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'button', 'input', 'select', 'output', 'strong'].includes(facts.tag)) push({ by: 'css', value: facts.tag });
  // Position inside the item.
  if (steps.length > 0) {
    push({ by: 'css', value: `:scope > ${steps.map((step) => `${step.tag}:nth-of-type(${step.nthOfType})`).join(' > ')}` }, true);
  }
  return out;
}
