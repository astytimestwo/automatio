/**
 * Code that runs inside the automated page.
 *
 * `pageLib` is one self-contained function: it references nothing outside its own
 * body, so its source text can be shipped to the page as is. `inPage(name)` wraps
 * one of its entries as a standalone function that an adapter's `evaluate` or a CDP
 * `Runtime.callFunctionOn` can run.
 *
 * Everything here only reads the page, with two exceptions that are explicit in
 * their names: `probe` may scroll the target into view (as the framework's own
 * click would), and `drawMarks`/`removeMarks` add and remove the temporary overlay
 * used for the annotated heal screenshot.
 */

export interface PageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementBrief {
  tag: string;
  role: string | null;
  name: string | null;
  text: string | null;
  rect: PageRect;
  path: string;
  position: string;
}

export interface FingerprintData {
  tag: string;
  role: string | null;
  name: string | null;
  text: string | null;
  attrs: Record<string, string>;
  column: string | null;
}

export interface RiskConfigInPage {
  /** Regular expression sources, matched case-insensitively against the accessible name. */
  namePatterns: string[];
  /** Regular expression sources that mark a form field as payment-like. */
  paymentFieldPatterns: string[];
  /** CSS selectors of CAPTCHA widgets. */
  captchaSelectors: string[];
  /** Regular expression sources matched against iframe src and title. */
  captchaFramePatterns: string[];
}

export interface ProbeInfo {
  visible: boolean;
  enabled: boolean;
  editable: boolean;
  /** Viewport coordinates, after any scrolling the probe did. */
  rect: PageRect;
  /** The centre of the element is under another element. */
  covered: boolean;
  /** The outermost container of whatever covers the element. */
  cover: ElementBrief | null;
  path: string;
  fingerprint: FingerprintData;
  inputType: string | null;
  risk: { nameMatch: string | null; paymentForm: boolean };
}

export interface PageSignals {
  url: string;
  readyState: string;
  title: string;
  viewport: { width: number; height: number; scrollX: number; scrollY: number; pageWidth: number; pageHeight: number };
  captcha: { present: boolean; rect: PageRect | null; label: string | null };
}

export interface AncestorFacts {
  tag: string;
  id: string | null;
  classes: string[];
  role: string | null;
  name: string | null;
  testIds: Array<{ attr: string; value: string }>;
  /** 1-based position among siblings with the same tag. */
  nthOfType: number;
}

export interface ElementFacts {
  tag: string;
  inputType: string | null;
  role: string | null;
  name: string | null;
  text: string | null;
  id: string | null;
  nameAttr: string | null;
  placeholder: string | null;
  labelText: string | null;
  ariaLabel: string | null;
  title: string | null;
  alt: string | null;
  href: string | null;
  valueAttr: string | null;
  classes: string[];
  testIds: Array<{ attr: string; value: string }>;
  /** Other attributes that tend to be stable: data-*, aria-controls and similar. */
  dataAttrs: Record<string, string>;
  enabled: boolean;
  /** 1-based position among siblings with the same tag. */
  nthOfType: number;
  sameTagSiblings: number;
  /** Nearest first, up to but not including `body`. */
  ancestors: AncestorFacts[];
  column: string | null;
  /** Text of the element just before this one, when it reads like a label (`<dt>Amount</dt>`). */
  precedingLabel: string | null;
  path: string;
}

export interface MarkSpec {
  ref: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FieldRead {
  /** Index of the row this value belongs to. */
  row: number;
  value: string;
  column: string | null;
  path: string;
}

export function pageLib() {
  const MARKS_KEY = Symbol.for('selfheal.marks');

  const norm = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
  const clip = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);
  const orNull = (value: string | null | undefined, max = 120): string | null => {
    const text = norm(value);
    return text === '' ? null : clip(text, max);
  };

  /**
   * Visible text of an element. `innerText` leaves out hidden descendants, which is
   * wanted, but it also applies CSS text-transform, which is not: a locator has to
   * match what is in the document, not how it is styled.
   */
  function visibleText(el: Element): string {
    const rendered = norm((el as HTMLElement).innerText ?? el.textContent);
    const source = norm(el.textContent);
    if (rendered !== source && rendered.toLowerCase() === source.toLowerCase()) return source;
    return rendered === '' ? source : rendered;
  }

  function implicitRole(el: Element): string | null {
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case 'a':
      case 'area':
        return el.hasAttribute('href') ? 'link' : null;
      case 'button':
      case 'summary':
        return 'button';
      case 'input': {
        const type = (el.getAttribute('type') ?? 'text').toLowerCase();
        if (type === 'button' || type === 'submit' || type === 'reset' || type === 'image') return 'button';
        if (type === 'checkbox') return 'checkbox';
        if (type === 'radio') return 'radio';
        if (type === 'range') return 'slider';
        if (type === 'number') return 'spinbutton';
        if (type === 'search') return 'searchbox';
        if (type === 'hidden') return null;
        return el.hasAttribute('list') ? 'combobox' : 'textbox';
      }
      case 'select':
        return el.hasAttribute('multiple') || Number(el.getAttribute('size') ?? '1') > 1 ? 'listbox' : 'combobox';
      case 'textarea':
        return 'textbox';
      case 'option':
        return 'option';
      case 'h1':
      case 'h2':
      case 'h3':
      case 'h4':
      case 'h5':
      case 'h6':
        return 'heading';
      case 'img':
        return 'img';
      case 'nav':
        return 'navigation';
      case 'main':
        return 'main';
      case 'aside':
        return 'complementary';
      case 'form':
        return 'form';
      case 'table':
        return 'table';
      case 'tr':
        return 'row';
      case 'td':
        return 'cell';
      case 'th':
        return 'columnheader';
      case 'ul':
      case 'ol':
        return 'list';
      case 'li':
        return 'listitem';
      case 'dialog':
        return 'dialog';
      case 'article':
        return 'article';
      default:
        return null;
    }
  }

  function roleOf(el: Element): string | null {
    const explicit = norm(el.getAttribute('role')).split(' ')[0];
    return explicit ? explicit : implicitRole(el);
  }

  function labelTextOf(el: Element): string | null {
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => norm(el.ownerDocument.getElementById(id)?.textContent))
        .filter(Boolean)
        .join(' ');
      if (text) return clip(text, 120);
    }
    const id = el.getAttribute('id');
    if (id) {
      for (const label of Array.from(el.ownerDocument.querySelectorAll('label'))) {
        if (label.getAttribute('for') === id) {
          const text = norm(label.textContent);
          if (text) return clip(text, 120);
        }
      }
    }
    const wrapping = el.closest('label');
    if (wrapping) {
      const clone = wrapping.cloneNode(true) as Element;
      for (const control of Array.from(clone.querySelectorAll('input, select, textarea, button'))) control.remove();
      const text = norm(clone.textContent);
      if (text) return clip(text, 120);
    }
    return null;
  }

  /** A simplified accessible name. The healer's tree uses the browser's own computation; this one is a hint. */
  function accName(el: Element): string | null {
    const tag = el.tagName.toLowerCase();
    const ariaLabel = norm(el.getAttribute('aria-label'));
    const fromLabelledBy = el.hasAttribute('aria-labelledby') ? labelTextOf(el) : null;
    if (fromLabelledBy) return fromLabelledBy;
    if (ariaLabel) return clip(ariaLabel, 120);
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      const type = (el.getAttribute('type') ?? '').toLowerCase();
      if (tag === 'input' && (type === 'submit' || type === 'button' || type === 'reset')) {
        const value = norm(el.getAttribute('value'));
        if (value) return clip(value, 120);
      }
      const label = labelTextOf(el);
      if (label) return label;
      const fallback = norm(el.getAttribute('title')) || norm(el.getAttribute('placeholder'));
      return fallback ? clip(fallback, 120) : null;
    }
    if (tag === 'img') return orNull(el.getAttribute('alt')) ?? orNull(el.getAttribute('title'));
    const role = roleOf(el);
    const nameFromContent = ['button', 'link', 'heading', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'checkbox', 'radio', 'switch', 'cell', 'columnheader', 'rowheader', 'treeitem', 'tooltip'];
    if (role && nameFromContent.includes(role)) {
      const text = visibleText(el);
      if (text) return clip(text, 120);
      const image = el.querySelector('img[alt], svg[aria-label]');
      const alt = norm(image?.getAttribute('alt') ?? image?.getAttribute('aria-label'));
      if (alt) return clip(alt, 120);
    }
    return orNull(el.getAttribute('title'));
  }

  function isVisible(el: Element): boolean {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const anyEl = el as Element & { checkVisibility?: (options: object) => boolean };
    if (typeof anyEl.checkVisibility === 'function') {
      return anyEl.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true });
    }
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
  }

  function isEnabled(el: Element): boolean {
    if ((el as HTMLButtonElement).disabled === true) return false;
    if (el.closest('fieldset[disabled]') && !el.closest('fieldset[disabled] > legend')) return false;
    for (let node: Element | null = el; node; node = node.parentElement) {
      const aria = node.getAttribute('aria-disabled');
      if (aria === 'true') return false;
      if (aria === 'false') break;
    }
    return true;
  }

  function isEditable(el: Element): boolean {
    const tag = el.tagName.toLowerCase();
    if (!isEnabled(el)) return false;
    if (tag === 'select') return true;
    if (tag === 'textarea') return !(el as HTMLTextAreaElement).readOnly;
    if (tag === 'input') {
      const type = (el.getAttribute('type') ?? 'text').toLowerCase();
      if (['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'hidden'].includes(type)) return false;
      return !(el as HTMLInputElement).readOnly;
    }
    return (el as HTMLElement).isContentEditable === true;
  }

  function rectOf(el: Element): PageRect {
    const rect = el.getBoundingClientRect();
    return { x: Math.round(rect.x * 10) / 10, y: Math.round(rect.y * 10) / 10, width: Math.round(rect.width * 10) / 10, height: Math.round(rect.height * 10) / 10 };
  }

  /** Index path from the document element: `1/0/3`, with `s` marking a hop out of a shadow root. */
  function domPath(el: Element): string {
    const parts: string[] = [];
    let node: Node | null = el;
    while (node && node !== el.ownerDocument.documentElement) {
      const parent: Node | null = node.parentNode;
      if (!parent) break;
      if (parent.nodeType === 11 && (parent as ShadowRoot).host) {
        parts.push(String(Array.prototype.indexOf.call((parent as ShadowRoot).children, node)), 's');
        node = (parent as ShadowRoot).host;
        continue;
      }
      parts.push(String(Array.prototype.indexOf.call((parent as Element).children, node)));
      node = parent;
    }
    return parts.reverse().join('/');
  }

  function elementByPath(path: string): Element | null {
    let node: Element | ShadowRoot | null = document.documentElement;
    if (path === '') return document.documentElement;
    for (const part of path.split('/')) {
      if (!node) return null;
      if (part === 's') {
        node = (node as Element).shadowRoot ?? null;
        continue;
      }
      node = (node.children[Number(part)] as Element | undefined) ?? null;
    }
    return node instanceof Element ? node : null;
  }

  const STABLE_ATTRS = ['id', 'name', 'type', 'href', 'placeholder', 'data-testid', 'data-test', 'data-test-id', 'data-qa', 'data-cy', 'aria-label', 'title', 'alt', 'role', 'for'];

  function stableAttrs(el: Element): Record<string, string> {
    const out: Record<string, string> = {};
    for (const attr of STABLE_ATTRS) {
      const value = el.getAttribute(attr);
      if (value !== null && value !== '') out[attr] = clip(value, 120);
    }
    return out;
  }

  /** For a table cell: the text of the header above it. */
  function columnHeader(el: Element): string | null {
    const cell = el.closest('td, th, [role="cell"], [role="gridcell"]');
    if (!cell || !cell.parentElement) return null;
    const table = cell.closest('table, [role="table"], [role="grid"]');
    if (!table) return null;
    let position = 0;
    for (const sibling of Array.from(cell.parentElement.children)) {
      if (sibling === cell) break;
      position += Number(sibling.getAttribute('colspan') ?? '1') || 1;
    }
    let headers = Array.from(table.querySelectorAll('thead th, thead td, [role="columnheader"]'));
    if (headers.length === 0) headers = Array.from(table.querySelectorAll('tr:first-child > th'));
    let at = 0;
    for (const header of headers) {
      if (at === position) return header === cell ? null : orNull(header.textContent, 80);
      at += Number(header.getAttribute('colspan') ?? '1') || 1;
    }
    return null;
  }

  function fingerprint(el: Element): FingerprintData {
    const isField = ['input', 'textarea', 'select'].includes(el.tagName.toLowerCase());
    return {
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      name: accName(el),
      // Never the value of a form field: it may be a secret.
      text: isField ? null : orNull(visibleText(el), 80),
      attrs: stableAttrs(el),
      column: columnHeader(el),
    };
  }

  function brief(el: Element): ElementBrief {
    return {
      tag: el.tagName.toLowerCase(),
      role: roleOf(el),
      name: accName(el) ?? orNull(el.getAttribute('aria-label')),
      text: orNull(visibleText(el), 80),
      rect: rectOf(el),
      path: domPath(el),
      position: getComputedStyle(el).position,
    };
  }

  function deepElementFromPoint(x: number, y: number): Element | null {
    let hit = document.elementFromPoint(x, y);
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }

  function hitTest(el: Element): { covered: boolean; outside: boolean; by: Element | null } {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) return { covered: false, outside: true, by: null };
    const hit = deepElementFromPoint(x, y);
    if (!hit) return { covered: false, outside: true, by: null };
    if (hit === el || el.contains(hit)) return { covered: false, outside: false, by: null };
    // A label that belongs to the control receives the click on its behalf.
    const label = hit.closest('label');
    if (label && ((label as HTMLLabelElement).control === el || label.contains(el))) return { covered: false, outside: false, by: null };
    // Shadow DOM: the hit may be inside the element's own shadow tree.
    const root = hit.getRootNode();
    if (root instanceof ShadowRoot && (root.host === el || el.contains(root.host))) return { covered: false, outside: false, by: null };
    return { covered: true, outside: false, by: hit };
  }

  /** The outermost ancestor of the covering element that does not contain the target. */
  function blockerRoot(hit: Element, target: Element): Element {
    let root = hit;
    while (root.parentElement && root.parentElement !== document.body && root.parentElement !== document.documentElement && !root.parentElement.contains(target)) {
      root = root.parentElement;
    }
    return root;
  }

  function riskSignals(el: Element, risk: RiskConfigInPage): { nameMatch: string | null; paymentForm: boolean } {
    const name = accName(el) ?? norm(el.getAttribute('value')) ?? '';
    let nameMatch: string | null = null;
    for (const source of risk.namePatterns) {
      if (new RegExp(source, 'i').test(name)) {
        nameMatch = source;
        break;
      }
    }
    let paymentForm = false;
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') ?? '').toLowerCase();
    const form = el.closest('form');
    const isSubmit = !!form && ((tag === 'button' && (type === '' || type === 'submit')) || (tag === 'input' && (type === 'submit' || type === 'image')) || (roleOf(el) === 'button' && type !== 'button' && type !== 'reset'));
    if (form && isSubmit) {
      const patterns = risk.paymentFieldPatterns.map((source) => new RegExp(source, 'i'));
      for (const field of Array.from(form.querySelectorAll('input, select, textarea'))) {
        const autocomplete = (field.getAttribute('autocomplete') ?? '').toLowerCase();
        if (autocomplete.startsWith('cc-')) {
          paymentForm = true;
          break;
        }
        const haystack = [field.getAttribute('name'), field.getAttribute('id'), field.getAttribute('placeholder'), field.getAttribute('aria-label'), labelTextOf(field)].map(norm).join(' | ');
        if (patterns.some((pattern) => pattern.test(haystack))) {
          paymentForm = true;
          break;
        }
      }
    }
    return { nameMatch, paymentForm };
  }

  function captchaSignal(risk: RiskConfigInPage): { present: boolean; rect: PageRect | null; label: string | null } {
    for (const selector of risk.captchaSelectors) {
      let found: Element[] = [];
      try {
        found = Array.from(document.querySelectorAll(selector));
      } catch {
        continue;
      }
      for (const el of found) {
        if (isVisible(el)) return { present: true, rect: rectOf(el), label: selector };
      }
    }
    const patterns = risk.captchaFramePatterns.map((source) => new RegExp(source, 'i'));
    for (const frame of Array.from(document.querySelectorAll('iframe'))) {
      const haystack = `${frame.getAttribute('src') ?? ''} ${frame.getAttribute('title') ?? ''}`;
      if (patterns.some((pattern) => pattern.test(haystack)) && isVisible(frame)) return { present: true, rect: rectOf(frame), label: 'iframe' };
    }
    return { present: false, rect: null, label: null };
  }

  function testIdsOf(el: Element, attrs: string[]): Array<{ attr: string; value: string }> {
    const out: Array<{ attr: string; value: string }> = [];
    for (const attr of attrs) {
      const value = el.getAttribute(attr);
      if (value) out.push({ attr, value });
    }
    return out;
  }

  function classesOf(el: Element): string[] {
    return Array.from(el.classList).slice(0, 12);
  }

  return {
    probe(el: Element, arg: { action: string; scroll: boolean; risk: RiskConfigInPage }): ProbeInfo {
      const visible = isVisible(el);
      const needsPointer = ['click', 'check', 'uncheck', 'hover'].includes(arg.action);
      let covered = false;
      let cover: ElementBrief | null = null;
      if (visible && needsPointer) {
        let hit = hitTest(el);
        if ((hit.covered || hit.outside) && arg.scroll) {
          // The framework's click scrolls the target into view, and tries other
          // alignments when something sticky sits on top. Do the same before
          // deciding that the target is covered.
          for (const block of ['center', 'start', 'end', 'nearest'] as const) {
            el.scrollIntoView({ block, inline: 'nearest', behavior: 'instant' });
            hit = hitTest(el);
            if (!hit.covered && !hit.outside) break;
          }
        }
        covered = hit.covered;
        cover = hit.by ? brief(blockerRoot(hit.by, el)) : null;
      }
      return {
        visible,
        enabled: isEnabled(el),
        editable: isEditable(el),
        rect: rectOf(el),
        covered,
        cover,
        path: domPath(el),
        fingerprint: fingerprint(el),
        inputType: el.tagName.toLowerCase() === 'input' ? (el.getAttribute('type') ?? 'text').toLowerCase() : null,
        risk: riskSignals(el, arg.risk),
      };
    },

    /**
     * The whole fast-path look in one call: how many elements match, what the single
     * match looks like, and whether a CAPTCHA is on the page. One round trip per step.
     */
    probeAll(elements: Element[], arg: { action: string; scroll: boolean; risk: RiskConfigInPage }): { count: number; info: ProbeInfo | null; matches: ElementBrief[]; captcha: boolean } {
      const lib = this as unknown as { probe(el: Element, a: typeof arg): ProbeInfo };
      return {
        count: elements.length,
        info: elements.length === 1 ? lib.probe(elements[0]!, arg) : null,
        matches: elements.length > 1 ? elements.slice(0, 5).map(brief) : [],
        captcha: captchaSignal(arg.risk).present,
      };
    },

    /** Paths of all matches, plus how many of them are visible. For post-conditions. */
    visibility(elements: Element[], arg: { max: number }): { count: number; visible: number; texts: string[] } {
      const shown = elements.filter(isVisible);
      return { count: elements.length, visible: shown.length, texts: shown.slice(0, 5).map((el) => visibleText(el).slice(0, arg.max)) };
    },

    /** Visible text of each match, for text post-conditions. */
    texts(elements: Element[], arg: { limit: number; max: number }): string[] {
      return elements.slice(0, arg.limit).map((el) => visibleText(el).slice(0, arg.max));
    },

    briefAll(elements: Element[], arg: { limit: number }): ElementBrief[] {
      return elements.slice(0, arg.limit).map(brief);
    },

    path(el: Element, _arg: null): string {
      return domPath(el);
    },

    /** A CSS selector that matches exactly this element in the current document, by position. */
    uniqueCss(el: Element, _arg: null): string {
      const parts: string[] = [];
      for (let node: Element | null = el; node && node !== document.documentElement; node = node.parentElement) {
        const parent: Element | null = node.parentElement;
        if (!parent) break;
        const twins = Array.from(parent.children).filter((sibling) => sibling.tagName === node!.tagName);
        parts.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${twins.indexOf(node) + 1})`);
      }
      return `html > ${parts.join(' > ')}`;
    },

    /** True when the element renders its text as bullets. */
    textIsMasked(el: Element, _arg: null): boolean {
      const security = (getComputedStyle(el) as CSSStyleDeclaration & { webkitTextSecurity?: string }).webkitTextSecurity;
      return (el.getAttribute('type') ?? '').toLowerCase() === 'password' || (security !== undefined && security !== '' && security !== 'none');
    },

    paths(elements: Element[], _arg: null): string[] {
      return elements.map(domPath);
    },

    brief(el: Element, _arg: null): ElementBrief {
      return brief(el);
    },

    briefByPath(arg: { path: string }): ElementBrief | null {
      const el = elementByPath(arg.path);
      return el ? brief(el) : null;
    },

    /** Returns the element itself. Only useful through CDP, where the caller wants a remote object. */
    elementByPath(arg: { path: string }): Element | null {
      return elementByPath(arg.path);
    },

    facts(el: Element, arg: { testIdAttrs: string[] }): ElementFacts {
      const tag = el.tagName.toLowerCase();
      const ancestors: AncestorFacts[] = [];
      for (let node = el.parentElement; node && node !== document.body && node !== document.documentElement && ancestors.length < 8; node = node.parentElement) {
        const twins: Element[] = node.parentElement ? Array.from(node.parentElement.children).filter((sibling) => sibling.tagName === node!.tagName) : [node];
        ancestors.push({ tag: node.tagName.toLowerCase(), id: node.getAttribute('id') || null, classes: classesOf(node), role: roleOf(node), name: orNull(node.getAttribute('aria-label')), testIds: testIdsOf(node, arg.testIdAttrs), nthOfType: twins.indexOf(node) + 1 });
      }
      const siblings = el.parentElement ? Array.from(el.parentElement.children).filter((sibling) => sibling.tagName === el.tagName) : [el];
      const dataAttrs: Record<string, string> = {};
      for (const attr of Array.from(el.attributes)) {
        if (arg.testIdAttrs.includes(attr.name)) continue;
        if ((attr.name.startsWith('data-') || attr.name === 'aria-controls' || attr.name === 'aria-haspopup' || attr.name === 'autocomplete' || attr.name === 'for') && attr.value !== '' && attr.value.length <= 80) {
          dataAttrs[attr.name] = attr.value;
        }
      }
      const isField = ['input', 'textarea', 'select'].includes(tag);
      return {
        tag,
        inputType: tag === 'input' ? (el.getAttribute('type') ?? 'text').toLowerCase() : null,
        role: roleOf(el),
        name: accName(el),
        text: isField ? null : orNull(visibleText(el), 120),
        id: el.getAttribute('id') || null,
        nameAttr: el.getAttribute('name') || null,
        placeholder: el.getAttribute('placeholder') || null,
        labelText: isField || el.hasAttribute('aria-labelledby') ? labelTextOf(el) : null,
        ariaLabel: orNull(el.getAttribute('aria-label')),
        title: orNull(el.getAttribute('title')),
        alt: orNull(el.getAttribute('alt')),
        href: el.getAttribute('href') || null,
        valueAttr: tag === 'input' && ['submit', 'button', 'reset'].includes((el.getAttribute('type') ?? '').toLowerCase()) ? el.getAttribute('value') : null,
        classes: classesOf(el),
        testIds: testIdsOf(el, arg.testIdAttrs),
        dataAttrs,
        enabled: isEnabled(el),
        nthOfType: siblings.indexOf(el) + 1,
        sameTagSiblings: siblings.length,
        ancestors,
        column: columnHeader(el),
        precedingLabel: (() => {
          const previous = el.previousElementSibling;
          if (!previous || previous.children.length > 1) return null;
          const text = norm(previous.textContent);
          return text !== '' && text.length <= 40 ? text : null;
        })(),
        path: domPath(el),
      };
    },

    pageSignals(arg: { risk: RiskConfigInPage }): PageSignals {
      const doc = document.documentElement;
      return {
        url: location.href,
        readyState: document.readyState,
        title: document.title,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          pageWidth: Math.max(doc.scrollWidth, document.body ? document.body.scrollWidth : 0, window.innerWidth),
          pageHeight: Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0, window.innerHeight),
        },
        captcha: captchaSignal(arg.risk),
      };
    },

    /** Current value of a field compared with an expected one, without returning the value itself. */
    valueMatches(el: Element, arg: { expected: string }): boolean {
      const value = (el as HTMLInputElement).value;
      if (typeof value === 'string') return value === arg.expected;
      return norm(el.textContent) === norm(arg.expected);
    },

    readValue(el: Element, _arg: null): string {
      const value = (el as HTMLInputElement).value;
      return typeof value === 'string' ? value : norm(el.textContent);
    },

    /**
     * Reads one field for every row. `rowPaths` identifies the rows; each matched
     * field element reports which row it sits in, so a row with no match or with
     * several is visible to the caller.
     */
    readFields(elements: Element[], arg: { rowPaths: string[]; attr: string | null }): FieldRead[] {
      const rows = arg.rowPaths.map((path) => elementByPath(path));
      const out: FieldRead[] = [];
      for (const el of elements) {
        let row = -1;
        for (let node: Element | null = el; node; node = node.parentElement) {
          const index = rows.indexOf(node);
          if (index >= 0) {
            row = index;
            break;
          }
        }
        let value: string;
        if (arg.attr) value = el.getAttribute(arg.attr) ?? '';
        else if (typeof (el as HTMLInputElement).value === 'string' && ['input', 'textarea', 'select'].includes(el.tagName.toLowerCase())) value = (el as HTMLInputElement).value;
        else value = visibleText(el);
        out.push({ row, value, column: columnHeader(el), path: domPath(el) });
      }
      return out;
    },

    /**
     * Rectangles (document coordinates) that must be blacked out before a
     * screenshot leaves the machine: password fields, fields that hold a secret
     * value, text that repeats one, and anything matching a redact selector.
     */
    secretRects(arg: { values: string[]; selectors: string[]; passwords?: boolean }): PageRect[] {
      const out: PageRect[] = [];
      const push = (el: Element) => {
        if (!isVisible(el)) return;
        const rect = el.getBoundingClientRect();
        out.push({ x: rect.left + window.scrollX, y: rect.top + window.scrollY, width: rect.width, height: rect.height });
      };
      for (const field of Array.from(document.querySelectorAll('input, textarea'))) {
        const value = (field as HTMLInputElement).value ?? '';
        const type = (field.getAttribute('type') ?? '').toLowerCase();
        // A field that renders its text as bullets hides it as well as a password field does.
        const security = (getComputedStyle(field) as CSSStyleDeclaration & { webkitTextSecurity?: string }).webkitTextSecurity;
        const selfMasking = type === 'password' || (security !== undefined && security !== '' && security !== 'none');
        if (selfMasking) {
          if (value !== '' && arg.passwords !== false) push(field);
        } else if (value !== '' && arg.values.some((secret) => secret !== '' && value.includes(secret))) push(field);
      }
      for (const selector of arg.selectors) {
        try {
          for (const el of Array.from(document.querySelectorAll(selector))) push(el);
        } catch {
          // An invalid selector in the redact list hides nothing; the caller validates the list up front.
        }
      }
      const long = arg.values.filter((secret) => secret.length >= 4);
      if (long.length > 0 && document.body) {
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const text = node.nodeValue ?? '';
          if (long.some((secret) => text.includes(secret)) && node.parentElement) push(node.parentElement);
        }
      }
      return out;
    },

    /**
     * Draws numbered boxes for the annotated screenshot. The overlay lives in a
     * closed shadow root on one host element, takes no pointer events and is
     * removed by `removeMarks` right after the capture.
     */
    drawMarks(arg: { marks: MarkSpec[]; masks: PageRect[]; scale: number }): number {
      const holder = window as unknown as Record<symbol, Element | undefined>;
      holder[MARKS_KEY]?.remove();
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0;overflow:visible;z-index:2147483647;pointer-events:none;';
      const root = host.attachShadow({ mode: 'closed' });
      const palette = ['#e6194b', '#0057e7', '#008744', '#b35900', '#7a1fa2', '#00838f', '#c2185b', '#4e342e'];
      const parts: string[] = [];
      for (const mask of arg.masks) {
        parts.push(`<div style="position:absolute;left:${mask.x}px;top:${mask.y}px;width:${mask.width}px;height:${mask.height}px;background:#000"></div>`);
      }
      for (const mark of arg.marks) {
        const color = palette[mark.ref % palette.length];
        // Sizes are divided by the screenshot scale so labels stay readable after downscaling.
        const zoom = 1 / Math.max(0.3, Math.min(1, arg.scale || 1));
        const font = Math.round(11 * zoom);
        const lineHeight = Math.round(15 * zoom);
        const border = Math.max(2, Math.round(2 * zoom));
        const labelTop = mark.y >= lineHeight ? mark.y - lineHeight : mark.y;
        parts.push(
          `<div style="position:absolute;left:${mark.x}px;top:${mark.y}px;width:${mark.width}px;height:${mark.height}px;outline:${border}px solid ${color};outline-offset:-1px;box-sizing:border-box"></div>` +
            `<div style="position:absolute;left:${mark.x}px;top:${labelTop}px;background:${color};color:#fff;font:700 ${font}px/${lineHeight}px Arial,Helvetica,sans-serif;padding:0 ${Math.round(4 * zoom)}px;white-space:nowrap">${mark.ref}</div>`,
        );
      }
      root.innerHTML = parts.join('');
      document.documentElement.appendChild(host);
      Object.defineProperty(holder, MARKS_KEY, { value: host, configurable: true, enumerable: false, writable: true });
      return arg.marks.length;
    },

    removeMarks(_arg: null): boolean {
      const holder = window as unknown as Record<symbol, Element | undefined>;
      const host = holder[MARKS_KEY];
      if (!host) return false;
      host.remove();
      delete holder[MARKS_KEY];
      return true;
    },
  };
}

export type PageLib = ReturnType<typeof pageLib>;
type ElementFns = { [K in keyof PageLib as PageLib[K] extends (el: Element, arg: any) => any ? K : never]: PageLib[K] };
type ElementsFns = { [K in keyof PageLib as PageLib[K] extends (els: Element[], arg: any) => any ? K : never]: PageLib[K] };
type PageFns = { [K in keyof PageLib as PageLib[K] extends (arg: any) => any ? (PageLib[K] extends (el: Element, arg: any) => any ? never : PageLib[K] extends (els: Element[], arg: any) => any ? never : K) : never]: PageLib[K] };

const LIB_SOURCE = pageLib.toString();
const cache = new Map<string, Function>();

function build(name: string, params: string): Function {
  const key = `${name}:${params}`;
  let fn = cache.get(key);
  if (!fn) {
    // The generated function carries the whole library in its own source text.
    fn = new Function(...params.split(','), `return (${LIB_SOURCE})().${name}(${params});`);
    // An adapter that can keep a handle to the library in the page may call the entry by name instead.
    Object.defineProperty(fn, LIBRARY_ENTRY, { value: name });
    cache.set(key, fn);
  }
  return fn;
}

/** Marks a function produced here with the name of the library entry it runs. */
export const LIBRARY_ENTRY: unique symbol = Symbol('library entry');
/** Source of an expression that evaluates to the library object. */
export const LIBRARY_EXPRESSION = `(${LIB_SOURCE})()`;

export function libraryEntryOf(fn: unknown): string | null {
  const name = (fn as Record<symbol, unknown> | null)?.[LIBRARY_ENTRY];
  return typeof name === 'string' ? name : null;
}

/** A standalone function that runs one element-level entry of the page library. */
export function onElement<K extends keyof ElementFns>(name: K): ElementFns[K] {
  return build(name as string, 'el,arg') as ElementFns[K];
}

/** A standalone function that runs one entry of the page library on a list of elements. */
export function onElements<K extends keyof ElementsFns>(name: K): ElementsFns[K] {
  return build(name as string, 'els,arg') as ElementsFns[K];
}

/** A standalone function that runs one page-level entry of the page library. */
export function onPage<K extends keyof PageFns>(name: K): PageFns[K] {
  return build(name as string, 'arg') as PageFns[K];
}

/** Source of a function declaration for CDP `Runtime.callFunctionOn`, with the element as `this`. */
export function cdpElementFunction(name: keyof ElementFns): string {
  return `function(arg){ return (${LIB_SOURCE})().${name as string}(this, arg); }`;
}

/** Source of an expression for CDP `Runtime.evaluate` that calls a page-level entry. */
export function cdpPageExpression(name: keyof PageFns, arg: unknown): string {
  return `(${LIB_SOURCE})().${name as string}(${JSON.stringify(arg)})`;
}
