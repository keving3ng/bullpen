export type Child = Node | string;

export interface ElementOptions {
  className?: string;
  text?: unknown;
  title?: unknown;
  attrs?: Readonly<Record<string, string>>;
}

const SAFE_ATTRIBUTE = /^(role|tabindex|type|aria-[a-z]+|data-[a-z-]+)$/;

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

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, options: ElementOptions = {}, children: readonly Child[] = []): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (options.className !== undefined) node.className = options.className;
  if (options.text !== undefined) node.textContent = displayText(options.text);
  if (options.title !== undefined) node.title = displayText(options.title);
  if (options.attrs !== undefined) setSafeAttributes(node, options.attrs);
  if (children.length > 0) node.append(...children.map(toNode));
  return node;
}

export function replaceContent(node: Element, children: readonly Child[]): void {
  node.replaceChildren(...children.map(toNode));
}
