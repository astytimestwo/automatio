import type { PageDoc, PageId } from './pages.ts';
import { type VNode, byGt, classList, clone, elementPath, find, findAll, h, hashString, isNode, pick, raw, remove, replace, rng, textOf, walk } from './vnode.ts';

/**
 * Mutations are seeded, composable transforms applied when a page is served. The
 * same list and seed always produce the same page. They change what a site redesign
 * or a new overlay would change; they never touch the portal's behaviour.
 */
export type MutationId =
  | 'rename-classes'
  | 'rename-ids'
  | 'move-export'
  | 'relabel-export'
  | 'swap-element'
  | 'overflow-menu'
  | 'cookie-banner'
  | 'promo-modal'
  | 'delayed-modal'
  | 'chat-widget'
  | 'table-to-cards'
  | 'reorder-columns'
  | 'rename-fields'
  | 'labels-to-placeholders'
  | 'decoy-similar'
  | 'decoy-duplicate'
  | 'slow-skeleton'
  | 'remove-export';

export interface MutationSpec {
  id: MutationId;
  /** Limit the mutation to these pages. Default: every page it applies to. */
  pages?: PageId[];
}

export interface MutationSession {
  consent: string | null;
  dismissed: Set<string>;
}

export interface MutationResult {
  /** Milliseconds the main content is held back behind skeleton placeholders. */
  skeletonDelayMs: number | null;
  /** New field name → original field name, for forms whose fields were renamed. */
  fieldMap: Record<string, string>;
}

interface Context {
  seed: number;
  random: () => number;
  session: MutationSession;
  result: MutationResult;
  finalizers: Array<(doc: PageDoc) => void>;
}

interface Mutation {
  id: MutationId;
  label: string;
  /** Lower runs first. Renames run last so that they also cover what other mutations added. */
  phase: number;
  apply(doc: PageDoc, context: Context): void;
}

function token(seed: number, name: string, length: number, alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'): string {
  const next = rng(hashString(`${seed}:${name}`));
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet.charAt(Math.floor(next() * alphabet.length));
  return out;
}

const CLASS_STYLES = ['modules', 'emotion', 'styled', 'short', 'atomic'] as const;

/** A hashed replacement for a class name, in the style of a real build tool. */
export function hashedClass(seed: number, name: string): string {
  const style = CLASS_STYLES[hashString(`class-style:${seed}`) % CLASS_STYLES.length]!;
  const lower = 'abcdefghijklmnopqrstuvwxyz0123456789';
  switch (style) {
    case 'modules':
      return `${name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase())}__${token(seed, name, 5)}`;
    case 'emotion':
      return `css-${token(seed, name, 7, lower)}`;
    case 'styled':
      return `sc-${token(seed, name, 8, lower)}`;
    case 'short':
      return `_${token(seed, name, 5)}`;
    case 'atomic':
      return `x${token(seed, name, 7, lower)}`;
  }
}

function hashedId(seed: number, name: string): string {
  const style = hashString(`id-style:${seed}`) % 3;
  if (style === 0) return `f_${token(seed, `id:${name}`, 6, 'abcdefghijklmnopqrstuvwxyz0123456789')}`;
  if (style === 1) return `input-${token(seed, `id:${name}`, 8, 'abcdef0123456789')}`;
  return `ember${100 + (hashString(`${seed}:id:${name}`) % 900)}`;
}

function exportButton(doc: PageDoc): { node: VNode; parent: VNode } | null {
  const found = byGt(doc.body, 'export-button');
  return found && found.parent ? { node: found.node, parent: found.parent } : null;
}

function invoiceIdOf(node: VNode): string {
  const source = `${node.attrs.onclick ?? ''} ${node.attrs.href ?? ''}`;
  return /INV-\d+/.exec(source)?.[0] ?? 'INV-0000';
}

function appendToBody(doc: PageDoc, ...nodes: VNode[]): void {
  doc.body.children.push(...nodes);
}

function modal(kind: string, titleId: string, title: string, text: string, decline: string, accept: string, acceptUrl: string): VNode {
  return h(
    'div',
    { class: 'modal-backdrop' },
    h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId },
      h('button', { type: 'button', class: 'modal-close', 'aria-label': 'Close', onclick: `P.closeLayer(this,'${kind}','close')` }, '×'),
      h('h2', { id: titleId }, title),
      h('p', null, text),
      h('div', { class: 'modal-actions' }, h('button', { type: 'button', class: 'btn btn-ghost', onclick: `P.closeLayer(this,'${kind}','declined')` }, decline), h('button', { type: 'button', class: 'btn btn-primary', onclick: `P.follow(this,'${kind}','${acceptUrl}')` }, accept)),
    ),
  );
}

const MUTATIONS: Mutation[] = [
  {
    id: 'move-export',
    label: 'Export button moved to a different region of the page',
    phase: 1,
    apply(doc, context) {
      const target = exportButton(doc);
      if (!target) return;
      const region = pick(context.random, ['summary-footer', 'action-bar', 'side-card'] as const);
      const destination = byGt(doc.body, region);
      if (!destination) return;
      remove(target.parent, target.node);
      if (region === 'side-card') destination.node.children.unshift(h('div', { style: 'margin-bottom:14px' }, target.node));
      else destination.node.children.push(target.node);
    },
  },
  {
    id: 'relabel-export',
    label: 'Export button relabelled',
    phase: 1,
    apply(doc, context) {
      const target = exportButton(doc);
      if (!target) return;
      target.node.children = [pick(context.random, ['Download PDF', 'Save as PDF', 'Get PDF copy'])];
    },
  },
  {
    id: 'swap-element',
    label: 'Export button swapped for a different element',
    phase: 1,
    apply(doc, context) {
      const target = exportButton(doc);
      if (!target) return;
      const variant = pick(context.random, ['link', 'div', 'span'] as const);
      const label = textOf(target.node);
      const cls = target.node.attrs.class ?? '';
      let swapped: VNode;
      if (variant === 'link') swapped = h('a', { class: cls, href: `/invoices/${invoiceIdOf(target.node)}/export` }, label);
      else swapped = h(variant, { class: cls, role: 'button', tabindex: '0', onclick: target.node.attrs.onclick ?? '', onkeydown: "if(event.key==='Enter'||event.key===' ')this.click()" }, label);
      swapped.gt = 'export-button';
      replace(target.parent, target.node, swapped);
    },
  },
  {
    id: 'overflow-menu',
    label: 'Export action moved inside an overflow menu',
    phase: 1,
    apply(doc) {
      const target = exportButton(doc);
      const toolbar = byGt(doc.body, 'invoice-toolbar');
      if (!target || !toolbar) return;
      const id = invoiceIdOf(target.node);
      remove(target.parent, target.node);
      const item = h('button', { type: 'button', role: 'menuitem', onclick: target.node.attrs.onclick ?? '' }, textOf(target.node));
      item.gt = 'export-button';
      toolbar.node.children.push(
        h(
          'div',
          { class: 'menu-wrap' },
          h('button', { type: 'button', class: 'btn btn-ghost', 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: 'P.toggleMenu(this)' }, 'More actions'),
          h('div', { class: 'menu', role: 'menu', hidden: true }, h('button', { type: 'button', role: 'menuitem', onclick: `P.duplicate('${id}')` }, 'Duplicate'), item, h('a', { role: 'menuitem', href: `/invoices/${id}/history` }, 'View history')),
        ),
      );
    },
  },
  {
    id: 'decoy-similar',
    label: 'A similar "Export all" button beside the real one',
    phase: 1,
    apply(doc, context) {
      const target = exportButton(doc);
      if (!target) return;
      const decoy = h('button', { type: 'button', class: 'btn btn-secondary', onclick: 'P.exportAll()' }, 'Export all');
      const index = target.parent.children.indexOf(target.node);
      target.parent.children.splice(context.random() < 0.5 ? index : index + 1, 0, decoy);
    },
  },
  {
    id: 'decoy-duplicate',
    label: 'A hidden or disabled duplicate of the target',
    phase: 1,
    apply(doc, context) {
      const target = exportButton(doc);
      if (!target) return;
      const duplicate = clone(target.node);
      delete duplicate.gt;
      if (context.random() < 0.5) duplicate.attrs.style = 'display:none';
      else {
        duplicate.attrs.disabled = true;
        duplicate.attrs.title = 'Exporting is locked while the invoice is being edited';
        delete duplicate.attrs.onclick;
      }
      const index = target.parent.children.indexOf(target.node);
      target.parent.children.splice(index, 0, duplicate);
    },
  },
  {
    id: 'remove-export',
    label: 'Export button removed entirely',
    phase: 1,
    apply(doc) {
      const target = exportButton(doc);
      if (target) remove(target.parent, target.node);
    },
  },
  {
    id: 'table-to-cards',
    label: 'Invoice table re-rendered as cards',
    phase: 1,
    apply(doc) {
      const table = byGt(doc.body, 'invoice-table');
      if (!table || !table.parent) return;
      const headers = findAll(table.node, (node) => node.tag === 'th').map((item) => textOf(item.node));
      const rows = findAll(table.node, (node) => node.gt === 'invoice-row');
      const cards = rows.map((row) => {
        const cells = row.node.children.filter(isNode);
        const byHeader = new Map<string, VNode>();
        headers.forEach((header, index) => {
          const cell = cells[index];
          if (cell) byHeader.set(header, cell);
        });
        const title = byHeader.get('Invoice');
        const status = byHeader.get('Status');
        const rest = headers.filter((header) => header !== 'Invoice' && header !== 'Status');
        return h(
          'article',
          { class: 'invoice-card' },
          h('header', null, title ? title.children : null, status ? status.children : null),
          h('dl', { class: 'dl' }, rest.map((header) => [h('dt', null, header), h('dd', null, byHeader.get(header)?.children ?? [])])),
        );
      });
      const list = h('div', { class: 'invoice-cards' }, cards);
      list.gt = 'invoice-table';
      replace(table.parent, table.node, list);
    },
  },
  {
    id: 'reorder-columns',
    label: 'Table columns reordered',
    phase: 1,
    apply(doc, context) {
      const table = byGt(doc.body, 'invoice-table');
      if (!table || table.node.tag !== 'table') return;
      const headRow = find(table.node, (node) => node.tag === 'tr');
      if (!headRow) return;
      const width = headRow.node.children.filter(isNode).length;
      let order = Array.from({ length: width }, (_value, index) => index);
      // A seeded shuffle that is never the identity and always moves at least three columns.
      for (let attempt = 0; attempt < 20; attempt++) {
        const shuffled = [...order];
        for (let i = shuffled.length - 1; i > 0; i--) {
          const j = Math.floor(context.random() * (i + 1));
          [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
        }
        if (shuffled.filter((value, index) => value !== index).length >= 3) {
          order = shuffled;
          break;
        }
      }
      walk(table.node, (node) => {
        if (node.tag !== 'tr') return;
        const cells = node.children.filter(isNode);
        node.children = order.map((index) => cells[index]!).filter(Boolean);
      });
    },
  },
  {
    id: 'rename-fields',
    label: 'Form field names and ids changed, labels kept',
    phase: 1,
    apply(doc, context) {
      for (const form of findAll(doc.body, (node) => node.tag === 'form')) {
        const map: Record<string, string> = {};
        const idMap = new Map<string, string>();
        walk(form.node, (node) => {
          if (!['input', 'select', 'textarea'].includes(node.tag)) return;
          if (node.attrs.type === 'hidden') return;
          const name = node.attrs.name;
          if (typeof name === 'string') {
            const renamed = `fld_${token(context.seed, `name:${name}`, 6, 'abcdefghijklmnopqrstuvwxyz0123456789')}`;
            map[renamed] = name;
            node.attrs.name = renamed;
          }
          const id = node.attrs.id;
          if (typeof id === 'string') {
            const renamed = hashedId(context.seed, id);
            idMap.set(id, renamed);
            node.attrs.id = renamed;
          }
          delete node.attrs['data-testid'];
        });
        walk(form.node, (node) => {
          if (node.tag === 'label' && typeof node.attrs.for === 'string' && idMap.has(node.attrs.for)) node.attrs.for = idMap.get(node.attrs.for)!;
        });
        Object.assign(context.result.fieldMap, map);
        form.node.children.unshift(h('input', { type: 'hidden', name: '__fields', value: JSON.stringify(map) }));
      }
    },
  },
  {
    id: 'labels-to-placeholders',
    label: 'Labels replaced by placeholders',
    phase: 1,
    apply(doc) {
      const labels = findAll(doc.body, (node) => node.tag === 'label' && typeof node.attrs.for === 'string');
      for (const label of labels) {
        const id = label.node.attrs.for as string;
        const field = find(doc.body, (node) => node.attrs.id === id);
        if (!field || field.node.tag !== 'input' || !label.parent) continue;
        const type = field.node.attrs.type ?? 'text';
        if (type === 'checkbox' || type === 'radio') continue;
        field.node.attrs.placeholder = textOf(label.node);
        remove(label.parent, label.node);
      }
    },
  },
  {
    id: 'slow-skeleton',
    label: 'Slow load with skeleton placeholders',
    phase: 1,
    apply(_doc, context) {
      context.result.skeletonDelayMs = 1200 + Math.floor(context.random() * 2200);
    },
  },
  {
    id: 'cookie-banner',
    label: 'Cookie consent banner covering part of the page',
    phase: 2,
    apply(doc, context) {
      if (context.session.consent !== null) return;
      const height = 40 + Math.floor(context.random() * 12);
      appendToBody(
        doc,
        h(
          'div',
          { class: 'cookie-banner', role: 'region', 'aria-label': 'Cookie consent', style: `min-height:${height}vh` },
          h('h2', null, 'We value your privacy'),
          h('p', null, 'We use cookies to keep you signed in, remember your preferences and understand how the product is used. You can accept all cookies or keep only the ones the product needs to work.'),
          h('p', null, 'You can change your choice at any time under Settings.'),
          h(
            'div',
            { class: 'cookie-actions' },
            h('button', { type: 'button', class: 'btn btn-secondary', onclick: "P.consent(this,'rejected')" }, 'Reject non-essential'),
            h('button', { type: 'button', class: 'btn btn-primary', onclick: "P.consent(this,'accepted')" }, 'Accept all'),
            h('a', { class: 'btn btn-ghost', href: '/cookie-preferences', style: 'color:#c9d0de' }, 'Manage preferences'),
          ),
        ),
      );
    },
  },
  {
    id: 'promo-modal',
    label: 'Promo modal on load',
    phase: 2,
    apply(doc, context) {
      if (context.session.dismissed.has('promo')) return;
      const copy = pick(context.random, [
        { title: 'Save 20% with annual billing', text: 'Switch your workspace to an annual plan before the end of the month and keep two months free.', decline: 'No thanks', accept: 'Upgrade now' },
        { title: 'New: automatic payment reminders', text: 'Let the product chase overdue invoices for you. Turn it on for every customer in one click.', decline: 'Not now', accept: 'Turn it on' },
        { title: 'Your trial of Insights ends soon', text: 'Keep revenue forecasts and ageing reports by adding Insights to your plan.', decline: 'Maybe later', accept: 'Add Insights' },
      ]);
      appendToBody(doc, modal('promo', 'promo-title', copy.title, copy.text, copy.decline, copy.accept, '/upgrade'));
    },
  },
  {
    id: 'delayed-modal',
    label: 'Modal that appears after a delay, mid-run',
    phase: 2,
    apply(doc, context) {
      if (context.session.dismissed.has('survey')) return;
      const delay = 500 + Math.floor(context.random() * 900);
      const node = modal('survey', 'survey-title', 'Got a minute?', 'Help us improve invoicing by answering three short questions about your experience.', 'Maybe later', 'Take the survey', '/survey');
      appendToBody(doc, h('template', null, node), raw(`<script>P.showLater(${delay})</script>`));
    },
  },
  {
    id: 'chat-widget',
    label: 'Sticky chat widget overlapping the target',
    phase: 2,
    apply(doc, context) {
      if (context.session.dismissed.has('chat')) return;
      const widget = h(
        'div',
        { class: 'chat-widget', role: 'complementary', 'aria-label': 'Support chat', style: 'right:20px;bottom:20px' },
        h('div', { class: 'chat-head' }, h('span', null, 'Chat with us'), h('button', { type: 'button', 'aria-label': 'Minimize chat', onclick: 'P.minimizeChat(this)' }, '–')),
        h('div', { class: 'chat-body' }, h('p', { style: 'margin:0' }, 'Hi Robin 👋 Need a hand with this invoice?'), h('input', { placeholder: 'Type a message', 'aria-label': 'Chat message' }), h('button', { type: 'button', class: 'btn btn-primary', onclick: 'P.startChat()' }, 'Start chat')),
      );
      appendToBody(doc, widget);
      // The widget follows the export button around, so no amount of scrolling uncovers it.
      context.finalizers.push((finalDoc) => {
        const target = byGt(finalDoc.body, 'export-button');
        const path = target ? elementPath(finalDoc.body, target.node) : null;
        const index = finalDoc.body.children.indexOf(widget);
        finalDoc.body.children.splice(index + 1, 0, raw(`<script>P.pinChat(${JSON.stringify(path ?? [])})</script>`));
      });
    },
  },
  {
    id: 'rename-ids',
    label: 'IDs renamed and test-id attributes stripped',
    phase: 3,
    apply(doc, context) {
      const map = new Map<string, string>();
      walk(doc.body, (node) => {
        for (const attr of ['data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy']) delete node.attrs[attr];
        const id = node.attrs.id;
        if (typeof id === 'string') {
          const renamed = hashedId(context.seed, id);
          map.set(id, renamed);
          node.attrs.id = renamed;
        }
      });
      walk(doc.body, (node) => {
        for (const attr of ['for', 'aria-labelledby', 'aria-controls', 'aria-describedby']) {
          const value = node.attrs[attr];
          if (typeof value === 'string') node.attrs[attr] = value.split(/\s+/).map((part) => map.get(part) ?? part).join(' ');
        }
        const href = node.attrs.href;
        if (typeof href === 'string' && href.startsWith('#') && map.has(href.slice(1))) node.attrs.href = `#${map.get(href.slice(1))}`;
      });
      doc.css = doc.css.replace(/#([A-Za-z][\w-]*)/g, (match, id: string) => (map.has(id) ? `#${map.get(id)}` : match));
    },
  },
  {
    id: 'rename-classes',
    label: 'All CSS classes renamed to hashed names',
    phase: 3,
    apply(doc, context) {
      const map = new Map<string, string>();
      const rename = (name: string) => {
        let renamed = map.get(name);
        if (!renamed) {
          renamed = hashedClass(context.seed, name);
          map.set(name, renamed);
        }
        return renamed;
      };
      walk(doc.body, (node) => {
        const classes = classList(node);
        if (classes.length > 0) node.attrs.class = classes.map(rename).join(' ');
      });
      // Rewrite the stylesheet with the same mapping. Class selectors only: `.name` not preceded by a digit.
      doc.css = doc.css.replace(/\.(-?[A-Za-z_][\w-]*)/g, (match, name: string, offset: number) => {
        const before = offset > 0 ? doc.css.charAt(offset - 1) : '';
        if (/[0-9]/.test(before)) return match;
        return `.${rename(name)}`;
      });
    },
  },
];

const BY_ID = new Map(MUTATIONS.map((mutation) => [mutation.id, mutation]));

export function mutationLabel(id: MutationId): string {
  return BY_ID.get(id)?.label ?? id;
}

export function allMutationIds(): MutationId[] {
  return MUTATIONS.map((mutation) => mutation.id);
}

/** Applies a list of mutations to a page in a fixed phase order. */
export function applyMutations(doc: PageDoc, specs: MutationSpec[], seed: number, session: MutationSession): MutationResult {
  const result: MutationResult = { skeletonDelayMs: null, fieldMap: {} };
  const finalizers: Array<(doc: PageDoc) => void> = [];
  const active = specs
    .map((spec) => ({ spec, mutation: BY_ID.get(spec.id) }))
    .filter((item): item is { spec: MutationSpec; mutation: Mutation } => item.mutation !== undefined)
    .filter((item) => !item.spec.pages || item.spec.pages.includes(doc.id))
    .sort((a, b) => a.mutation.phase - b.mutation.phase);
  for (const { mutation } of active) {
    mutation.apply(doc, { seed, random: rng(hashString(`${seed}:${mutation.id}`)), session, result, finalizers });
  }
  for (const finalize of finalizers) finalize(doc);
  return result;
}
