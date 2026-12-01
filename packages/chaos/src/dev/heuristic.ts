import { ZERO_USAGE } from '@selfheal/protocol';
import type { HealProvider, HealRequest, HealResult } from 'selfheal';

/**
 * A stand-in for the model, for development and tests only.
 *
 * It answers heal requests with simple word matching on the element list. It exists
 * so the whole pipeline (capture, answer checking, locator generation, validation,
 * cache, warm runs) can be exercised offline and deterministically.
 *
 * It is not a healer and nothing measured with it is a result: its provider name
 * starts with `test:`, its cost is zero, and the eval runner marks every scoreboard
 * produced with it as not measured.
 */
interface Line {
  ref: number | null;
  depth: number;
  role: string;
  name: string;
  states: string;
  raw: string;
  index: number;
}

const STOP = new Set(['the', 'a', 'an', 'in', 'on', 'of', 'to', 'for', 'button', 'link', 'field', 'dropdown', 'input', 'box', 'sidebar', 'table', 'rows', 'row', 'and']);
const SYNONYMS: Record<string, string[]> = {
  export: ['export', 'download', 'pdf', 'save as'],
  invoice: ['invoice', 'pdf'],
  'sign': ['sign', 'log'],
  save: ['save', 'update', 'apply'],
  email: ['email', 'e-mail'],
  password: ['password', 'passphrase'],
  vat: ['vat', 'tax'],
  currency: ['currency'],
  settings: ['settings', 'preferences'],
};
const CLOSERS = /^(close|×|✕|x|no thanks|not now|maybe later|later|dismiss|reject|reject non-essential|decline|minimi[sz]e chat|minimi[sz]e|hide|skip|got it)$/i;

function parse(tree: string): Line[] {
  const lines: Line[] = [];
  tree.split('\n').forEach((raw, index) => {
    const match = /^(\s*)(?:\[(\d+)\] )?([A-Za-z-]+(?: layer)?)(?: \(([^)]*)\))?(?: ("(?:[^"\\]|\\.)*"))?(.*)$/.exec(raw);
    if (!match) return;
    let name = '';
    if (match[5]) {
      try {
        name = JSON.parse(match[5]) as string;
      } catch {
        name = match[5].slice(1, -1);
      }
    }
    lines.push({ ref: match[2] ? Number(match[2]) : null, depth: match[1]!.length / 2, role: match[3]!, name, states: `${match[4] ?? ''} ${match[6] ?? ''}`, raw, index });
  });
  return lines;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOP.has(word));
}

function score(intent: string, line: Line, action: string): number {
  const name = line.name.toLowerCase();
  if (name === '') return 0;
  const clickable = ['button', 'link', 'menuitem', 'clickable', 'tab', 'checkbox', 'radio', 'switch'];
  const typeable = ['textbox', 'searchbox', 'combobox', 'spinbutton'];
  if (action === 'fill' && !typeable.includes(line.role)) return 0;
  if (action === 'select' && line.role !== 'combobox' && line.role !== 'listbox') return 0;
  if ((action === 'click' || action === 'hover') && !clickable.includes(line.role)) return 0;
  if (/disabled/.test(line.states)) return 0;
  let total = 0;
  const intentWords = words(intent);
  // An identifier in the intent (INV-1042) decides the match on its own.
  const identifiers = intent.toLowerCase().match(/[a-z]+-?\d{2,}/g) ?? [];
  if (identifiers.length > 0) return identifiers.every((identifier) => name.includes(identifier)) ? 5 : 0;
  // The first meaningful word says what the element does; a candidate that lacks it is a different control.
  const lead = intentWords[0];
  if (lead && action !== 'fill' && action !== 'select' && !(SYNONYMS[lead] ?? [lead]).some((variant) => name.includes(variant))) return 0;
  for (const word of intentWords) {
    const variants = SYNONYMS[word] ?? [word];
    if (name.includes(word)) total += 2;
    else if (variants.some((variant) => name.includes(variant))) total += 1.2;
  }
  // "Export all" is not "Export invoice": extra scope words in the name count against it.
  if (/\ball\b/.test(name) && !/\ball\b/.test(intent.toLowerCase())) total -= 2.5;
  const nameWords = words(line.name);
  const extra = nameWords.filter((word) => !intentWords.some((intentWord) => (SYNONYMS[intentWord] ?? [intentWord]).some((variant) => word.includes(variant) || variant.includes(word)))).length;
  total -= extra * 0.25;
  return total;
}

function descendants(lines: Line[], parent: Line): Line[] {
  const out: Line[] = [];
  for (let i = parent.index + 1; i < lines.length; i++) {
    const line = lines.find((candidate) => candidate.index === i);
    if (!line) continue;
    if (line.depth <= parent.depth) break;
    out.push(line);
  }
  return out;
}

export class HeuristicProvider implements HealProvider {
  readonly name = 'test:heuristic';
  readonly model = 'word-matching';
  readonly requests: HealRequest[] = [];

  async heal(request: HealRequest): Promise<HealResult> {
    this.requests.push(request);
    const started = performance.now();
    const lines = parse(request.tree);
    const answer = request.mode === 'extract' ? this.extract(request, lines) : this.target(request, lines);
    return { answer: answer as HealResult['answer'], usage: { ...ZERO_USAGE }, latencyMs: Math.round(performance.now() - started), provider: this.name, model: this.model, raw: JSON.stringify(answer) };
  }

  private target(request: HealRequest, lines: Line[]): unknown {
    const base = { target_ref: null as number | null, blocker_ref: null as number | null, dismiss_action: null as 'click' | 'escape' | null, dismiss_ref: null as number | null, reveal_ref: null as number | null };
    const rejected = new Set<number>();
    const previous = request.previous?.answer as { target_ref?: number | null } | undefined;
    if (previous?.target_ref != null && !/was opened/.test(request.previous?.problem ?? '')) rejected.add(previous.target_ref);

    const ranked = lines
      .filter((line) => line.ref !== null && !rejected.has(line.ref))
      .map((line) => ({ line, value: score(request.intent, line, request.action) }))
      .sort((a, b) => b.value - a.value);
    const best = ranked[0];
    const second = ranked[1];
    const good = best !== undefined && best.value >= 1.5;

    // Something in the way: a dialog or floating layer with a control that only closes it.
    const layers = lines.filter((line) => /^(dialog|alertdialog)$/.test(line.role) || line.role === 'floating layer' || /floating|modal/.test(line.states));
    for (const layer of layers) {
      const inside = descendants(lines, layer);
      if (best && inside.includes(best.line)) continue;
      const closer = inside.find((line) => line.ref !== null && CLOSERS.test(line.name.trim()));
      const covering = request.failure === 'covered' || /modal/.test(layer.states) || layer.role === 'dialog';
      if (closer && covering) {
        return { ...base, outcome: 'blocked', blocker_ref: layer.ref, dismiss_action: 'click', dismiss_ref: closer.ref, target_ref: good ? best.line.ref : null, confidence: 0.8, reason: `"${layer.name || layer.role}" is in the way; "${closer.name}" closes it.` };
      }
    }
    if (good) {
      if (second && second.value === best.value && second.line.name === best.line.name) {
        return { ...base, outcome: 'unsure', confidence: 0.3, reason: `Two elements named "${best.line.name}" fit equally well.` };
      }
      return { ...base, outcome: 'target', target_ref: best.line.ref, confidence: Math.min(0.95, 0.5 + best.value / 10), reason: `"${best.line.name}" matches the intent best.` };
    }
    const menu = lines.find((line) => line.ref !== null && /opens a menu|collapsed/.test(line.states) && !rejected.has(line.ref));
    if (menu && request.action === 'click' && !request.previous) {
      return { ...base, outcome: 'hidden', reveal_ref: menu.ref, confidence: 0.6, reason: `Nothing matches; "${menu.name}" may contain it.` };
    }
    return { ...base, outcome: 'absent', confidence: 0.7, reason: 'No element on the page does this job.' };
  }

  private extract(request: HealRequest, lines: Line[]): unknown {
    const fields = request.fields.map((field) => field.name);
    // The first repeated container: a row, article or group that has several numbered children and a sibling of the same kind.
    let item: Line | undefined;
    for (const role of ['row', 'article', 'listitem', 'group']) {
      for (const candidate of lines.filter((line) => line.ref !== null && line.role === role)) {
        const inside = descendants(lines, candidate).filter((line) => line.ref !== null);
        const hasData = inside.some((line) => ['cell', 'gridcell', 'definition', 'text', 'link'].includes(line.role));
        const headerOnly = inside.length > 0 && inside.every((line) => line.role === 'columnheader');
        if (inside.length >= 3 && hasData && !headerOnly) {
          item = candidate;
          break;
        }
      }
      if (item) break;
    }
    if (!item) return { outcome: 'absent', item_ref: null, fields: fields.map((name) => ({ name, ref: null })), confidence: 0.6, reason: 'No repeated items were found.' };
    const inside = descendants(lines, item);
    const headers = lines.filter((line) => line.role === 'columnheader').map((line) => line.name.toLowerCase());
    const cells = inside.filter((line) => line.role === 'cell' || line.role === 'gridcell');
    const out: Array<{ name: string; ref: number | null }> = [];
    for (const name of fields) {
      const key = name.toLowerCase();
      const alias: Record<string, string[]> = { number: ['invoice', 'number', '#'], customer: ['customer', 'client'], issued: ['issued'], due: ['due'], amount: ['amount', 'total'], status: ['status', 'state'] };
      const wanted = alias[key] ?? [key];
      let ref: number | null = null;
      // Table: the cell under the matching header.
      const column = headers.findIndex((header) => wanted.some((word) => header.includes(word)));
      if (cells.length > 0 && column >= 0 && cells[column]) {
        const cell = cells[column]!;
        const link = descendants(lines, cell).find((line) => line.role === 'link' && line.ref !== null);
        ref = key === 'number' && link ? link.ref : cell.ref;
      }
      // Cards: the definition after the matching term.
      if (ref === null) {
        const term = inside.findIndex((line) => line.role === 'term' && wanted.some((word) => line.name.toLowerCase().includes(word)));
        const definition = term >= 0 ? inside.slice(term + 1).find((line) => line.role === 'definition') : undefined;
        if (definition) ref = definition.ref;
      }
      // Otherwise by what the value looks like.
      if (ref === null) {
        const looks: Record<string, RegExp> = { number: /^INV-\d+$/, status: /^(Open|Paid|Overdue|Draft)$/, amount: /^\$[\d,.]+$/ };
        const pattern = looks[key];
        const found = pattern ? inside.find((line) => line.ref !== null && pattern.test(line.name.trim())) : undefined;
        if (found) ref = found.ref;
      }
      out.push({ name, ref });
    }
    return { outcome: 'found', item_ref: item.ref, fields: out, confidence: 0.75, reason: 'The first repeated item and its fields were matched by header or label.' };
  }
}
