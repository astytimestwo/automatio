/**
 * The mock portal renders pages as a small element tree instead of HTML strings, so
 * that mutations are tree transforms: find a node, move it, rename its classes.
 *
 * `gt` ("ground truth") is a server-side label that mutations use to find their
 * targets. It is never serialised, so nothing in the served page tells the engine
 * which element is which.
 */
export interface VNode {
  tag: string;
  attrs: Record<string, string | true>;
  children: Array<VNode | string>;
  gt?: string;
  /** Raw HTML, used for inline scripts and templates. Only for tag `#raw`. */
  html?: string;
}

export type Child = VNode | string | number | null | undefined | false | Child[];

export function h(tag: string, attrs: Record<string, string | number | boolean | null | undefined> | null = null, ...children: Child[]): VNode {
  const clean: Record<string, string | true> = {};
  let gt: string | undefined;
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'gt') gt = String(value);
    else clean[key] = value === true ? true : String(value);
  }
  const node: VNode = { tag, attrs: clean, children: flatten(children) };
  if (gt !== undefined) node.gt = gt;
  return node;
}

function flatten(children: Child[]): Array<VNode | string> {
  const out: Array<VNode | string> = [];
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) out.push(...flatten(child));
    else if (typeof child === 'number') out.push(String(child));
    else out.push(child);
  }
  return out;
}

export function raw(html: string): VNode {
  return { tag: '#raw', attrs: {}, children: [], html };
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

export function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

export function render(node: VNode | string): string {
  if (typeof node === 'string') return escapeText(node);
  if (node.tag === '#raw') return node.html ?? '';
  let out = `<${node.tag}`;
  for (const [key, value] of Object.entries(node.attrs)) {
    out += value === true ? ` ${key}` : ` ${key}="${escapeAttr(value)}"`;
  }
  out += '>';
  if (VOID.has(node.tag)) return out;
  for (const child of node.children) out += render(child);
  return `${out}</${node.tag}>`;
}

export function isNode(value: VNode | string): value is VNode {
  return typeof value !== 'string';
}

/** Depth-first walk over element nodes. Return `false` from the visitor to skip a subtree. */
export function walk(root: VNode, visit: (node: VNode, parent: VNode | null) => void | false, parent: VNode | null = null): void {
  if (root.tag === '#raw') return;
  if (visit(root, parent) === false) return;
  for (const child of [...root.children]) {
    if (isNode(child)) walk(child, visit, root);
  }
}

export function find(root: VNode, predicate: (node: VNode) => boolean): { node: VNode; parent: VNode | null } | null {
  let found: { node: VNode; parent: VNode | null } | null = null;
  walk(root, (node, parent) => {
    if (found) return false;
    if (predicate(node)) {
      found = { node, parent };
      return false;
    }
    return undefined;
  });
  return found;
}

export function findAll(root: VNode, predicate: (node: VNode) => boolean): Array<{ node: VNode; parent: VNode | null }> {
  const out: Array<{ node: VNode; parent: VNode | null }> = [];
  walk(root, (node, parent) => {
    if (predicate(node)) out.push({ node, parent });
  });
  return out;
}

export function byGt(root: VNode, gt: string): { node: VNode; parent: VNode | null } | null {
  return find(root, (node) => node.gt === gt);
}

export function remove(parent: VNode, node: VNode): boolean {
  const index = parent.children.indexOf(node);
  if (index < 0) return false;
  parent.children.splice(index, 1);
  return true;
}

export function replace(parent: VNode, node: VNode, ...replacements: VNode[]): boolean {
  const index = parent.children.indexOf(node);
  if (index < 0) return false;
  parent.children.splice(index, 1, ...replacements);
  return true;
}

export function clone(node: VNode): VNode {
  const copy: VNode = { tag: node.tag, attrs: { ...node.attrs }, children: node.children.map((child) => (isNode(child) ? clone(child) : child)) };
  if (node.gt !== undefined) copy.gt = node.gt;
  if (node.html !== undefined) copy.html = node.html;
  return copy;
}

export function textOf(node: VNode | string): string {
  if (typeof node === 'string') return node;
  if (node.tag === '#raw') return '';
  return node.children.map(textOf).join('');
}

export function classList(node: VNode): string[] {
  const value = node.attrs.class;
  return typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : [];
}

/** Index path of a node from the root, counting element children only (raw nodes count as their own elements). */
export function elementPath(root: VNode, target: VNode): number[] | null {
  if (root === target) return [];
  let index = 0;
  for (const child of root.children) {
    if (!isNode(child)) continue;
    if (child.tag === '#raw') {
      // Raw HTML may contain several elements or none; callers avoid placing raw nodes before targets.
      index += countRawElements(child.html ?? '');
      continue;
    }
    const inner = elementPath(child, target);
    if (inner) return [index, ...inner];
    index += 1;
  }
  return null;
}

function countRawElements(html: string): number {
  // Only top-level <script> and <template> tags are ever emitted raw.
  return (html.match(/<(script|template|style)\b/g) ?? []).length;
}

/** Small deterministic random number generator, so that a seed always produces the same mutation. */
export function rng(seed: number): () => number {
  let state = (seed >>> 0) + 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pick<T>(random: () => number, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

export function hashString(text: string): number {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
