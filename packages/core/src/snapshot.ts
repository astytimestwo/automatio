import type { CdpSession } from './driver.ts';
import type { PageRect } from './inpage.ts';

/**
 * Builds the pruned accessibility tree that is sent to the model.
 *
 * Two CDP calls provide the raw material: `Accessibility.getFullAXTree` (roles and
 * accessible names as the browser computes them, each with a DOM node id) and
 * `DOMSnapshot.captureSnapshot` (structure, attributes, layout boxes). Both work the
 * same under any CDP-based framework.
 *
 * Form field values are never read, so a typed secret cannot end up in the tree.
 */

export interface RawSnapshot {
  ax: AxNode[];
  dom: DomDocument;
  strings: string[];
  viewport: { width: number; height: number; scrollX: number; scrollY: number; pageWidth: number; pageHeight: number };
}

interface AxNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  properties?: Array<{ name: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
}

interface RareData<T> {
  index: number[];
  value?: T[];
}

interface DomDocument {
  nodes: {
    parentIndex?: number[];
    nodeType?: number[];
    nodeName?: number[];
    nodeValue?: number[];
    backendNodeId?: number[];
    attributes?: number[][];
    isClickable?: RareData<never>;
    pseudoType?: RareData<number>;
    shadowRootType?: RareData<number>;
  };
  layout: { nodeIndex: number[]; bounds: number[][]; styles?: number[][] };
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}

const STYLES = ['display', 'visibility', 'opacity', 'position', 'pointer-events'] as const;

export async function captureRaw(session: CdpSession): Promise<RawSnapshot> {
  const [axResult, snapshot, metrics] = await Promise.all([
    session.send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree'),
    session.send<{ documents: DomDocument[]; strings: string[] }>('DOMSnapshot.captureSnapshot', { computedStyles: [...STYLES] }),
    session.send<{ cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number }; cssContentSize: { width: number; height: number } }>('Page.getLayoutMetrics'),
  ]);
  const dom = snapshot.documents[0];
  if (!dom) throw new Error('the page has no document to snapshot');
  return {
    ax: axResult.nodes,
    dom,
    strings: snapshot.strings,
    viewport: {
      width: metrics.cssVisualViewport.clientWidth,
      height: metrics.cssVisualViewport.clientHeight,
      scrollX: metrics.cssVisualViewport.pageX,
      scrollY: metrics.cssVisualViewport.pageY,
      pageWidth: Math.max(metrics.cssContentSize.width, metrics.cssVisualViewport.clientWidth),
      pageHeight: Math.max(metrics.cssContentSize.height, metrics.cssVisualViewport.clientHeight),
    },
  };
}

export interface TreeNode {
  /** Number the model uses to point at this element. Null for context-only lines. */
  ref: number | null;
  backendId: number;
  tag: string;
  role: string | null;
  name: string | null;
  /** Text directly inside this element (not inside its children). */
  text: string | null;
  attrs: Record<string, string>;
  /** Document coordinates. */
  rect: PageRect | null;
  interactive: boolean;
  disabled: boolean;
  states: string[];
  position: string;
  kind: 'control' | 'structure' | 'text' | 'overlay' | 'item';
  depth: number;
  children: TreeNode[];
  parent: TreeNode | null;
  /** Extra note appended to the line, e.g. "the failing selector matches this". */
  note: string | null;
  /** Number of following siblings folded into this line. */
  folded: number;
}

export interface PageTree {
  text: string;
  refs: Map<number, TreeNode>;
  byBackendId: Map<number, TreeNode>;
  truncated: boolean;
  viewport: RawSnapshot['viewport'];
  stats: { domNodes: number; lines: number; refs: number; chars: number };
}

export interface TreeOptions {
  mode: 'target' | 'extract';
  maxChars: number;
  maxRefs: number;
  /** DOM node ids whose subtrees are left out (user redact list). */
  redact: Set<number>;
  /** Applied to every piece of page text. */
  scrub: (text: string) => string;
  /** Notes to attach to specific elements, by DOM node id. */
  notes: Map<number, string>;
}

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem',
]);
const STRUCTURE_ROLES = new Set([
  'dialog', 'alertdialog', 'banner', 'navigation', 'main', 'contentinfo', 'complementary', 'region', 'form', 'search', 'table', 'grid', 'treegrid', 'row', 'rowgroup', 'list', 'listitem', 'menu', 'menubar',
  'tablist', 'tabpanel', 'toolbar', 'group', 'radiogroup', 'article', 'heading', 'alert', 'status', 'columnheader', 'rowheader', 'cell', 'gridcell', 'img', 'figure', 'tooltip', 'progressbar', 'term', 'definition',
]);
/** Roles that only earn a line when they have a name or interesting content. */
const NEEDS_NAME = new Set(['region', 'form', 'group', 'img', 'rowgroup', 'figure']);
const SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'head', 'meta', 'link', 'title', 'base', 'br', 'wbr', 'path', 'defs', 'clippath', 'lineargradient', 'g', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'use', 'symbol', 'mask']);
const ITEM_ROLES = new Set(['row', 'listitem', 'article', 'cell', 'gridcell', 'columnheader', 'rowheader', 'term', 'definition', 'heading', 'img']);
const KEPT_ATTRS = ['id', 'name', 'type', 'href', 'placeholder', 'title', 'alt', 'role', 'aria-label', 'aria-expanded', 'aria-haspopup', 'aria-modal', 'aria-disabled', 'disabled', 'tabindex', 'contenteditable', 'for', 'class'];

function implicitRole(tag: string, attrs: Record<string, string>): string | null {
  switch (tag) {
    case 'a':
      return 'href' in attrs ? 'link' : null;
    case 'button':
    case 'summary':
      return 'button';
    case 'input': {
      const type = (attrs.type ?? 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (type === 'hidden') return null;
      return 'textbox';
    }
    case 'select':
      return 'combobox';
    case 'textarea':
      return 'textbox';
    case 'option':
      return 'option';
    case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6':
      return 'heading';
    case 'img':
      return 'img';
    case 'nav':
      return 'navigation';
    case 'main':
      return 'main';
    case 'aside':
      return 'complementary';
    case 'dialog':
      return 'dialog';
    case 'table':
      return 'table';
    case 'tr':
      return 'row';
    case 'td':
      return 'cell';
    case 'th':
      return 'columnheader';
    case 'ul': case 'ol':
      return 'list';
    case 'li':
      return 'listitem';
    case 'article':
      return 'article';
    case 'dt':
      return 'term';
    case 'dd':
      return 'definition';
    default:
      return null;
  }
}

const clean = (value: string): string => value.replace(/\s+/g, ' ').trim();
const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

interface DomNode {
  index: number;
  parent: number;
  type: number;
  tag: string;
  value: string;
  backendId: number;
  attrs: Record<string, string>;
  children: number[];
  layout: number;
  clickable: boolean;
  pseudo: boolean;
}

function parseDom(raw: RawSnapshot): DomNode[] {
  const { dom, strings } = raw;
  const nodes = dom.nodes;
  const count = nodes.nodeType?.length ?? 0;
  const str = (index: number | undefined) => (index === undefined || index < 0 ? '' : (strings[index] ?? ''));
  const clickable = new Set(nodes.isClickable?.index ?? []);
  const pseudo = new Set(nodes.pseudoType?.index ?? []);
  const layoutOf = new Map<number, number>();
  dom.layout.nodeIndex.forEach((nodeIndex, layoutIndex) => {
    if (!layoutOf.has(nodeIndex)) layoutOf.set(nodeIndex, layoutIndex);
  });
  const out: DomNode[] = [];
  for (let i = 0; i < count; i++) {
    const attrs: Record<string, string> = {};
    const flat = nodes.attributes?.[i] ?? [];
    for (let a = 0; a + 1 < flat.length; a += 2) {
      const name = str(flat[a]).toLowerCase();
      if (KEPT_ATTRS.includes(name) || name.startsWith('data-test') || name === 'data-qa' || name === 'data-cy') attrs[name] = str(flat[a + 1]);
    }
    out.push({
      index: i,
      parent: nodes.parentIndex?.[i] ?? -1,
      type: nodes.nodeType?.[i] ?? 0,
      tag: str(nodes.nodeName?.[i]).toLowerCase(),
      value: str(nodes.nodeValue?.[i]),
      backendId: nodes.backendNodeId?.[i] ?? 0,
      attrs,
      children: [],
      layout: layoutOf.get(i) ?? -1,
      clickable: clickable.has(i),
      pseudo: pseudo.has(i),
    });
  }
  for (const node of out) {
    if (node.parent >= 0) out[node.parent]?.children.push(node.index);
  }
  return out;
}

/** Builds the tree and its text. Pure: the same snapshot always gives the same refs. */
export function buildTree(raw: RawSnapshot, options: TreeOptions): PageTree {
  const dom = parseDom(raw);
  const strings = raw.strings;
  const layout = raw.dom.layout;
  const axByBackend = new Map<number, AxNode>();
  for (const ax of raw.ax) {
    if (ax.backendDOMNodeId === undefined) continue;
    const role = ax.role?.value ?? '';
    if (role === 'StaticText' || role === 'InlineTextBox' || role === 'LineBreak') continue;
    const existing = axByBackend.get(ax.backendDOMNodeId);
    if (!existing || (existing.ignored && !ax.ignored)) axByBackend.set(ax.backendDOMNodeId, ax);
  }

  const style = (node: DomNode, name: (typeof STYLES)[number]): string => {
    if (node.layout < 0) return '';
    const index = layout.styles?.[node.layout]?.[STYLES.indexOf(name)];
    return index === undefined || index < 0 ? '' : (strings[index] ?? '');
  };
  const rectOf = (node: DomNode): PageRect | null => {
    if (node.layout < 0) return null;
    const bounds = layout.bounds[node.layout];
    if (!bounds || bounds.length < 4) return null;
    return { x: bounds[0]!, y: bounds[1]!, width: bounds[2]!, height: bounds[3]! };
  };
  const axProp = (ax: AxNode | undefined, name: string): unknown => ax?.properties?.find((property) => property.name === name)?.value?.value;

  const body = dom.find((node) => node.type === 1 && node.tag === 'body');
  const roots: TreeNode[] = [];
  const byBackendId = new Map<number, TreeNode>();

  const ownText = (node: DomNode): string => {
    let text = '';
    for (const childIndex of node.children) {
      const child = dom[childIndex];
      if (child && child.type === 3 && child.layout >= 0) text += ` ${child.value}`;
    }
    return clean(text);
  };

  /** All rendered text under a node, for naming elements the browser left unnamed. */
  const deepText = (node: DomNode, budget: { left: number }): string => {
    let text = '';
    for (const childIndex of node.children) {
      if (budget.left <= 0) break;
      const child = dom[childIndex];
      if (!child) continue;
      if (child.type === 3 && child.layout >= 0) {
        const piece = clean(child.value);
        text += ` ${piece}`;
        budget.left -= piece.length;
      } else if (child.type === 1 && !SKIP_TAGS.has(child.tag) && child.layout >= 0) text += ` ${deepText(child, budget)}`;
    }
    return clean(text);
  };

  const visit = (node: DomNode, parent: TreeNode | null, depth: number, coveredByName: string | null): TreeNode[] => {
    if (node.type !== 1 || node.pseudo || SKIP_TAGS.has(node.tag)) return [];
    if (options.redact.has(node.backendId)) return [];
    if (node.layout < 0) return []; // display: none, or otherwise not rendered
    if (style(node, 'visibility') === 'hidden' || style(node, 'visibility') === 'collapse') {
      // Children can override visibility; descend without emitting this node.
      return node.children.flatMap((childIndex) => (dom[childIndex] ? visit(dom[childIndex]!, parent, depth, coveredByName) : []));
    }
    const rect = rectOf(node);
    const ax = axByBackend.get(node.backendId);
    const axUsable = ax !== undefined && ax.ignored !== true;
    let role: string | null = axUsable ? (ax.role?.value ?? null) : null;
    if (role === 'generic' || role === 'none' || role === 'presentation' || role === 'paragraph' || role === 'LayoutTable' || role === 'LayoutTableRow' || role === 'LayoutTableCell' || role === 'Section' || role === '') role = null;
    if (role === null) {
      const explicit = clean(node.attrs.role ?? '').split(' ')[0];
      role = explicit || implicitRole(node.tag, node.attrs);
      if (role === 'presentation' || role === 'none') role = null;
    }
    let name: string | null = axUsable ? clean(ax.name?.value ?? '') || null : null;
    if (name === null) name = clean(node.attrs['aria-label'] ?? '') || clean(node.attrs.alt ?? '') || clean(node.attrs.title ?? '') || null;
    const text = ownText(node);

    const tabindex = node.attrs.tabindex !== undefined ? Number(node.attrs.tabindex) : NaN;
    const nativelyInteractive = ['button', 'select', 'textarea', 'summary'].includes(node.tag) || (node.tag === 'a' && 'href' in node.attrs) || (node.tag === 'input' && (node.attrs.type ?? '').toLowerCase() !== 'hidden');
    let interactive = nativelyInteractive || (role !== null && INTERACTIVE_ROLES.has(role)) || node.attrs.contenteditable === 'true' || node.attrs.contenteditable === '' || (Number.isFinite(tabindex) && tabindex >= 0 && role !== null);
    const hasSize = rect !== null && rect.width > 0 && rect.height > 0;
    if (!hasSize && interactive && role !== 'option') return [];
    if (style(node, 'pointer-events') === 'none' && !nativelyInteractive) interactive = false;

    const disabled = 'disabled' in node.attrs || node.attrs['aria-disabled'] === 'true' || axProp(ax, 'disabled') === true;
    const states: string[] = [];
    if (disabled) states.push('disabled');
    const expanded = node.attrs['aria-expanded'];
    if (expanded === 'true') states.push('expanded');
    if (expanded === 'false') states.push('collapsed');
    if (node.attrs['aria-haspopup'] && node.attrs['aria-haspopup'] !== 'false') states.push('opens a menu');
    if (axProp(ax, 'checked') === 'true' || axProp(ax, 'checked') === true) states.push('checked');
    if (axProp(ax, 'selected') === true) states.push('selected');
    if (axProp(ax, 'modal') === true || node.attrs['aria-modal'] === 'true') states.push('modal');
    if (axProp(ax, 'required') === true) states.push('required');

    const position = style(node, 'position');
    const floating = position === 'fixed' || position === 'sticky';

    let kind: TreeNode['kind'] | null = null;
    if (interactive) kind = 'control';
    else if (role !== null && STRUCTURE_ROLES.has(role) && !(NEEDS_NAME.has(role) && name === null)) kind = 'structure';
    else if (floating && hasSize) kind = 'overlay';

    // A clickable element the browser gave no role (a <div> with a click handler).
    // It counts as a control only if nothing interactive is inside it; that is decided after the children.
    // A <label> forwards clicks to its control; listing it would only duplicate the control.
    const maybeClickable = kind === null && node.clickable && hasSize && node.tag !== 'label';

    const emitsLine = kind !== null;
    if (kind === 'control' && name === null) {
      // Unnamed control: fall back to its text, then to hints that tell fields apart.
      name = clip(deepText(node, { left: 120 }), 100) || clean(node.attrs.placeholder ?? '') || null;
    }
    const nameForChildren = emitsLine && name ? name : coveredByName;

    const self: TreeNode = {
      ref: null,
      backendId: node.backendId,
      tag: node.tag,
      role,
      name: name === null ? null : options.scrub(clip(name, 100)),
      text: null,
      attrs: node.attrs,
      rect,
      interactive,
      disabled,
      states,
      position,
      kind: kind ?? 'text',
      depth,
      children: [],
      parent,
      note: options.notes.get(node.backendId) ?? null,
      folded: 0,
    };

    // A <select>'s options: list a few, they tell fields apart.
    const childDepth = emitsLine ? depth + 1 : depth;
    const childParent = emitsLine ? self : parent;
    let children: TreeNode[] = [];
    if (node.tag === 'select') {
      children = [];
    } else {
      for (const childIndex of node.children) {
        const child = dom[childIndex];
        if (child) children.push(...visit(child, childParent, childDepth, nameForChildren));
      }
    }

    // Text directly inside this element, unless an emitted ancestor's name already says it.
    const showText = text !== '' && !(nameForChildren && clean(nameForChildren).toLowerCase().includes(text.toLowerCase()));

    if (maybeClickable && !children.some((child) => containsControl(child))) {
      const label = clip(deepText(node, { left: 120 }), 100);
      if (label !== '' && rect !== null && rect.width * rect.height < raw.viewport.width * raw.viewport.height * 0.4) {
        self.kind = 'control';
        self.interactive = true;
        self.role = 'clickable';
        self.name = options.scrub(label);
        self.children = [];
        byBackendId.set(node.backendId, self);
        return [self];
      }
    }

    if (emitsLine) {
      self.children = children;
      for (const child of children) child.parent = self;
      if (showText && kind !== 'control') {
        if (self.name === null && (kind === 'structure' || kind === 'overlay') && children.length === 0) self.name = options.scrub(clip(text, 100));
        else self.children.unshift(textNode(node, text, self, depth + 1, rect, options));
      }
      byBackendId.set(node.backendId, self);
      return [self];
    }
    if (showText) {
      const line = textNode(node, text, parent, depth, rect, options);
      byBackendId.set(node.backendId, line);
      return [line, ...children];
    }
    // In extract mode a generic container can still be "one item of a list".
    if (options.mode === 'extract' && children.length > 0) {
      self.kind = 'item';
      self.children = children;
      for (const child of children) {
        child.parent = self;
        bumpDepth(child, 1);
      }
      byBackendId.set(node.backendId, self);
      return [self];
    }
    return children;
  };

  if (body) roots.push(...visit(body, null, 0, null));
  if (options.mode === 'extract') pruneItemWrappers(roots);

  // ---- assign refs
  const refs = new Map<number, TreeNode>();
  let next = 1;
  const inView = (node: TreeNode): number => {
    if (!node.rect) return Number.MAX_SAFE_INTEGER;
    const top = raw.viewport.scrollY;
    const bottom = top + raw.viewport.height;
    if (node.rect.y + node.rect.height >= top && node.rect.y <= bottom) return 0;
    return node.rect.y > bottom ? node.rect.y - bottom : top - (node.rect.y + node.rect.height);
  };
  const wantsRef = (node: TreeNode): boolean => {
    if (node.kind === 'control') return true;
    if (node.kind === 'overlay') return true;
    // Anything that floats above the page can be a blocker, whatever its role: it needs a number to be pointed at.
    if (node.kind === 'structure' && (node.position === 'fixed' || node.position === 'sticky')) return true;
    if (node.role === 'dialog' || node.role === 'alertdialog' || node.role === 'alert' || node.role === 'banner' || node.role === 'complementary') return true;
    if (options.mode === 'extract') return node.kind === 'item' || node.kind === 'text' || (node.role !== null && ITEM_ROLES.has(node.role));
    return false;
  };
  const all: TreeNode[] = [];
  const collect = (nodes: TreeNode[]) => {
    for (const node of nodes) {
      all.push(node);
      collect(node.children);
    }
  };
  collect(roots);
  let candidates = all.filter(wantsRef);
  let truncated = false;
  if (candidates.length > options.maxRefs) {
    // Too many: keep what is in or near the viewport.
    const keep = new Set([...candidates].sort((a, b) => inView(a) - inView(b)).slice(0, options.maxRefs));
    candidates = candidates.filter((node) => keep.has(node));
    truncated = true;
  }
  const refSet = new Set(candidates);
  for (const node of all) {
    if (refSet.has(node)) {
      node.ref = next++;
      refs.set(node.ref, node);
    }
  }

  // ---- render, shrinking until it fits
  if (options.mode === 'extract') foldRepeats(roots, 3, () => true);
  let level = 0;
  let text = render(roots, level);
  while (text.length > options.maxChars && level < 4) {
    level += 1;
    truncated = true;
    if (level === 2) foldRepeats(roots, 3, (node) => !containsControl(node));
    if (level === 3) foldRepeats(roots, 4, () => true);
    text = render(roots, level);
  }
  if (text.length > options.maxChars) {
    const lines = text.split('\n');
    let size = 0;
    const kept: string[] = [];
    for (const line of lines) {
      if (size + line.length + 1 > options.maxChars - 40) break;
      kept.push(line);
      size += line.length + 1;
    }
    kept.push('… (the rest of the page is not listed)');
    text = kept.join('\n');
  }
  // Only refs that are actually printed may be used in an answer.
  const printed = new Set<number>();
  for (const match of text.matchAll(/^\s*\[(\d+)\]/gm)) printed.add(Number(match[1]));
  for (const ref of Array.from(refs.keys())) {
    if (!printed.has(ref)) refs.delete(ref);
  }

  return { text, refs, byBackendId, truncated, viewport: raw.viewport, stats: { domNodes: dom.length, lines: text.split('\n').length, refs: refs.size, chars: text.length } };
}

function textNode(node: DomNode, text: string, parent: TreeNode | null, depth: number, rect: PageRect | null, options: TreeOptions): TreeNode {
  return {
    ref: null,
    backendId: node.backendId,
    tag: node.tag,
    role: null,
    name: null,
    text: options.scrub(text),
    attrs: node.attrs,
    rect,
    interactive: false,
    disabled: false,
    states: [],
    position: '',
    kind: 'text',
    depth,
    children: [],
    parent,
    note: options.notes.get(node.backendId) ?? null,
    folded: 0,
  };
}

function bumpDepth(node: TreeNode, by: number): void {
  node.depth += by;
  for (const child of node.children) bumpDepth(child, by);
}

function containsControl(node: TreeNode): boolean {
  return node.kind === 'control' || node.children.some(containsControl);
}

/**
 * In extract mode every generic container became an `item`. Keep only those that
 * can be "one item of a list": a container with at least one sibling container of
 * the same tag. Everything else is a layout wrapper and is flattened away.
 */
function pruneItemWrappers(nodes: TreeNode[]): void {
  const flatten = (list: TreeNode[], parent: TreeNode | null): TreeNode[] => {
    for (const node of list) node.children = flatten(node.children, node);
    // Two containers are "the same kind of thing" when they have the same tag, start
    // with the same kind of child and hold about the same number of children.
    const alike = (a: TreeNode, b: TreeNode) => a.tag === b.tag && Math.abs(a.children.length - b.children.length) <= 1 && (a.children[0]?.role ?? a.children[0]?.kind) === (b.children[0]?.role ?? b.children[0]?.kind);
    const items = list.filter((node) => node.kind === 'item');
    const repeats = new Set(items.filter((node) => items.some((other) => other !== node && alike(node, other))));
    const out: TreeNode[] = [];
    for (const node of list) {
      const repeated = repeats.has(node) && node.children.length >= 2;
      if (node.kind === 'item' && !repeated) {
        for (const child of node.children) {
          child.parent = parent;
          bumpDepth(child, -1);
          out.push(child);
        }
      } else {
        node.parent = parent;
        out.push(node);
      }
    }
    return out;
  };
  const flat = flatten(nodes, null);
  nodes.length = 0;
  nodes.push(...flat);
}

function shape(node: TreeNode): string {
  return `${node.kind}:${node.role ?? ''}:${node.tag}:${node.children.length}`;
}

/** Folds runs of similar siblings after the first `keep`, replacing them with a count. */
function foldRepeats(nodes: TreeNode[], keep: number, eligible: (node: TreeNode) => boolean): void {
  const fold = (list: TreeNode[]): TreeNode[] => {
    const out: TreeNode[] = [];
    let run = 0;
    let runShape = '';
    for (const node of list) {
      const nodeShape = shape(node);
      const rowLike = node.kind === 'item' || node.role === 'row' || node.role === 'listitem' || node.role === 'article';
      const repeating = rowLike && nodeShape === runShape && node.children.length > 0 && eligible(node);
      if (repeating) run += 1;
      else {
        run = 1;
        runShape = nodeShape;
      }
      if (repeating && run > keep) {
        const last = out[out.length - 1];
        if (last) last.folded += 1 + node.folded;
        continue;
      }
      node.children = fold(node.children);
      out.push(node);
    }
    return out;
  };
  const folded = fold(nodes);
  nodes.length = 0;
  nodes.push(...folded);
}

function line(node: TreeNode, level: number): string {
  const indent = '  '.repeat(Math.min(node.depth, 12));
  const ref = node.ref === null ? '' : `[${node.ref}] `;
  const textMax = level >= 1 ? 48 : 110;
  let body: string;
  if (node.kind === 'text') {
    body = `text ${JSON.stringify(clip(node.text ?? '', textMax))}`;
  } else if (node.kind === 'overlay' && (node.role === null || !STRUCTURE_ROLES.has(node.role))) {
    const size = node.rect ? `, ${Math.round(node.rect.width)}x${Math.round(node.rect.height)}` : '';
    body = `floating layer (${node.position}${size})${node.name ? ` ${JSON.stringify(clip(node.name, textMax))}` : ''}`;
  } else if (node.kind === 'item') {
    body = 'group';
  } else {
    body = node.role ?? node.tag;
    if (node.name) body += ` ${JSON.stringify(clip(node.name, textMax))}`;
    if (node.kind === 'control') {
      const type = node.attrs.type;
      if (node.tag === 'input' && type && !['text', 'submit', 'button', 'checkbox', 'radio'].includes(type)) body += ` type=${type}`;
      const placeholder = node.attrs.placeholder;
      if (placeholder && placeholder !== node.name) body += ` placeholder=${JSON.stringify(clip(placeholder, 40))}`;
      const href = node.attrs.href;
      if (href && level < 2 && !href.startsWith('javascript:')) body += ` → ${clip(href.replace(/^https?:\/\/[^/]+/, ''), 50)}`;
    }
    if (node.position === 'fixed' || node.position === 'sticky') node.states.includes('floating') || node.states.push('floating');
  }
  const states = node.states.length > 0 ? ` (${node.states.join(', ')})` : '';
  const note = node.note ? `  ← ${node.note}` : '';
  return `${indent}${ref}${body}${states}${note}`;
}

function render(nodes: TreeNode[], level: number): string {
  const lines: string[] = [];
  const walk = (list: TreeNode[]) => {
    for (const node of list) {
      // At the tightest levels, plain text without a ref is the first thing to go.
      if (level >= 4 && node.kind === 'text' && node.ref === null) continue;
      lines.push(line(node, level));
      walk(node.children);
      if (node.folded > 0) lines.push(`${'  '.repeat(Math.min(node.depth, 12))}… ${node.folded} more like the one above`);
    }
  };
  walk(nodes);
  return lines.join('\n');
}

/** Tokens a tree of this size costs, roughly, for budgeting. */
export function estimateTreeTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
