import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const ROOT_TESTS_PATH = 'scripts/root-tests.json';
const TEST_SUFFIX = '.test.ts';
const ASKS_WHICH_USER = /\bgete?[ug]id\b|\buserInfo\b/u;
const TYPE_IMPORT = /^(?:import|export) type [^;]*;$/gmu;
const LOADED_FILE = /\b(?:from|import)\s*\(?\s*['"](\.[^'"]+)\.js['"]/gu;

export function rootTests(root) {
  return JSON.parse(readFileSync(join(root, ROOT_TESTS_PATH), 'utf8'));
}

function filesLoadedBy(root, path, text) {
  return [...text.replace(TYPE_IMPORT, '').matchAll(LOADED_FILE)]
    .map(([, specifier]) => `${join(dirname(path), specifier)}.ts`)
    .filter((file) => existsSync(join(root, file)));
}

function whoAsksWhichUser(root, test) {
  const texts = new Map();
  const seen = new Set([test]);
  for (const path of seen) {
    const text = readFileSync(join(root, path), 'utf8');
    texts.set(path, text);
    const loaded = path.endsWith(TEST_SUFFIX) ? filesLoadedBy(root, path, text) : [];
    for (const file of loaded) seen.add(file);
  }
  return [...seen].find((path) => ASKS_WHICH_USER.test(texts.get(path)));
}

export function rootTestProblems(root, tests) {
  const listed = rootTests(root);
  const unknown = listed.filter((path) => !tests.includes(path)).map((path) => `${path}: in ${ROOT_TESTS_PATH} but not a test file; remove it`);
  const missing = tests
    .filter((path) => !listed.includes(path))
    .map((path) => ({ path, asker: whoAsksWhichUser(root, path) }))
    .filter(({ asker }) => asker !== undefined)
    .map(({ path, asker }) => `${path}: ${asker} asks which user it runs as; add the test to ${ROOT_TESTS_PATH}, so the build also runs it as root`);
  return [...unknown, ...missing];
}
