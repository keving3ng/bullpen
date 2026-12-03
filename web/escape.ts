/**
 * The one way the web UI puts data on the page. Every value becomes a text node or `textContent`, never markup,
 * so ticket titles, coordinator output and Workbench or Keg text show as literal text. No markup-parsing DOM
 * API is used anywhere in web/ (web/no-inner-html.test.ts checks).
 */

export type Child = Node | string;

export interface ElementOptions {
  className?: string;
  /** Shown as text: strings as they are, other values as JSON. */
  text?: unknown;
  /** The hover title, as text. */
  title?: unknown;
  /** Plain attributes; only roles, tabindex, type, aria-* and data-* are allowed (never on*, style, href, src). */
  attrs?: Readonly<Record<string, string>>;
}

const SAFE_ATTRIBUTE = /^(role|tabindex|type|aria-[a-z]+|data-[a-z-]+)$/;

/** Any value as display text: '' for null and undefined, JSON for objects and arrays. */
export function displayText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

function toNode(child: Child): Node {
  if (typeof child === 'string') return document.createTextNode(child);
  return child;
}

function setSafeAttributes(node: HTMLElement, attrs: Readonly<Record<string, string>>): void {
  for (const [name, value] of Object.entries(attrs)) {
    if (!SAFE_ATTRIBUTE.test(name)) throw new Error(`el: attribute ${name} is not allowed`);
    node.setAttribute(name, value);
  }
}

/** Creates an element whose text and title are set as text and whose children are appended as nodes. */
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, options: ElementOptions = {}, children: readonly Child[] = []): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className !== undefined) node.className = options.className;
  if (options.text !== undefined) node.textContent = displayText(options.text);
  if (options.title !== undefined) node.title = displayText(options.title);
  if (options.attrs !== undefined) setSafeAttributes(node, options.attrs);
  if (children.length > 0) node.append(...children.map(toNode));
  return node;
}

/** Replaces everything inside `node` with `children` (strings become text nodes). */
export function replaceContent(node: Element, children: readonly Child[]): void {
  node.replaceChildren(...children.map(toNode));
}
