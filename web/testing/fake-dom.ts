export class FakeText {
  constructor(public data: string) {}

  get textContent(): string {
    return this.data;
  }
}

export type FakeChild = FakeElement | FakeText;

type Listener = () => void;

export class FakeElement {
  className = '';
  title = '';
  hidden = false;
  scrollTop = 0;
  readonly scrollHeight = 0;
  readonly clientHeight = 0;
  readonly style = { left: '', width: '' };
  childNodes: FakeChild[] = [];
  readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();

  constructor(public readonly tagName: string) {}

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.childNodes = [new FakeText(value)];
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((child): child is FakeElement => child instanceof FakeElement);
  }

  append(...nodes: unknown[]): void {
    for (const node of nodes) this.childNodes.push(toFakeChild(node));
  }

  replaceChildren(...nodes: unknown[]): void {
    this.childNodes = nodes.map(toFakeChild);
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  click(): void {
    for (const listener of this.listeners.get('click') ?? []) listener();
  }
}

function toFakeChild(node: unknown): FakeChild {
  if (node instanceof FakeElement || node instanceof FakeText) return node;
  throw new Error('fake DOM: only fake nodes can be appended');
}

export function installFakeDocument(): void {
  const fakeDocument = {
    createElement: (tag: string): FakeElement => new FakeElement(tag.toUpperCase()),
    createTextNode: (text: string): FakeText => new FakeText(text),
  };
  Object.defineProperty(globalThis, 'document', { value: fakeDocument, configurable: true, writable: true });
}

export function asFake(node: unknown): FakeElement {
  if (node instanceof FakeElement) return node;
  throw new Error('not a fake element');
}

export function allElements(root: FakeElement): FakeElement[] {
  return [root, ...root.children.flatMap(allElements)];
}
