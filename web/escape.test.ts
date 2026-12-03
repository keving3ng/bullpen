import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayText, el, replaceContent } from './escape.js';
import { allElements, asFake, FakeText, installFakeDocument } from './testing/fake-dom.js';

const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
const MARKUP_PROPERTY = ['inner', 'HTML'].join('');

installFakeDocument();

test('displayText turns any value into plain text', () => {
  assert.equal(displayText(undefined), '');
  assert.equal(displayText(null), '');
  assert.equal(displayText(HOSTILE), HOSTILE);
  assert.equal(displayText(42), '42');
  assert.equal(displayText(false), 'false');
  assert.equal(displayText({ a: '<b>' }), '{"a":"<b>"}');
  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;
  assert.equal(displayText(cyclic), '[object Object]');
});

test('el sets text as a single text node, never markup', () => {
  const node = asFake(el('div', { className: 'x', text: HOSTILE, title: HOSTILE }));
  assert.equal(node.textContent, HOSTILE);
  assert.equal(node.title, HOSTILE);
  assert.equal(node.children.length, 0);
  assert.equal(node.childNodes.length, 1);
  assert.ok(node.childNodes[0] instanceof FakeText);
  assert.equal(Object.prototype.hasOwnProperty.call(node, MARKUP_PROPERTY), false);
});

test('el children: strings become text nodes', () => {
  const node = asFake(el('p', {}, [HOSTILE, el('span', { text: HOSTILE })]));
  assert.equal(node.textContent, `${HOSTILE}${HOSTILE}`);
  assert.deepEqual(allElements(node).map((element) => element.tagName), ['P', 'SPAN']);
});

test('el refuses attributes that could run code or load content', () => {
  for (const name of ['onclick', 'onerror', 'style', 'href', 'src', 'srcdoc', 'formaction']) {
    assert.throws(() => el('div', { attrs: { [name]: 'x' } }), new RegExp(name));
  }
  const node = asFake(el('button', { attrs: { type: 'button', role: 'tab', 'aria-selected': 'true', 'data-tab': 'q' } }));
  assert.equal(node.attributes.get('aria-selected'), 'true');
});

test('replaceContent swaps children and keeps strings as text', () => {
  const target = el('div', {}, [el('span', { text: 'old' })]);
  replaceContent(target, [HOSTILE]);
  assert.equal(asFake(target).textContent, HOSTILE);
  assert.equal(asFake(target).children.length, 0);
});
