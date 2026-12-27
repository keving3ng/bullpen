import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkbenchProject } from '../clients/workbench.js';
import type { ProjectConfig } from '../config.js';
import { githubAuthPaused } from '../coordinator/credential-pause.js';
import { isProtectedProject } from '../dispatch-authority.js';
import { openDatabase } from '../store/db.js';
import { listEvents } from '../store/events.js';
import { Redactor } from '../store/redact.js';
import { syncWorkbenchProjects } from './sync.js';

const TOKEN = 'made-up-default-token';
const FILE_PROJECT: ProjectConfig = { name: 'overpour', kind: 'code', workbenchProject: 'pour', repo: 'https://github.com/kev/overpour.git', testCommand: ['npm', 'test'], deploy: { kind: 'push' } };

function listed(id: string, name: string, repoUrl: string | undefined, status: WorkbenchProject['status'] = 'active'): WorkbenchProject {
  return { id, name, status, ...(repoUrl === undefined ? {} : { repoUrl }) };
}

interface Repo {
  status?: number;
  push?: boolean;
  branch?: string;
  fullName?: string;
}

function setup(catalog: WorkbenchProject[], excluded: string[] = [], failsToPrepare: string[] = []) {
  const db = openDatabase(':memory:');
  const redactor = new Redactor();
  redactor.register(TOKEN);
  const projects: ProjectConfig[] = [FILE_PROJECT];
  const prepared: string[] = [];
  const repos = new Map<string, Repo>();
  const asked: string[] = [];
  const outage = { workbench: false };
  const sync = (): Promise<void> => syncWorkbenchProjects({
    db, redactor, projects, excluded, isProtected: isProtectedProject,
    workbench: { listProjects: async () => { if (outage.workbench) throw new Error('workbench unreachable'); return catalog; } },
    token: async () => TOKEN,
    fetch: async (input) => {
      const slug = String(input).replace('https://api.github.com/repos/', '');
      asked.push(slug);
      const repo = repos.get(slug) ?? {};
      if (repo.status !== undefined) return new Response('{}', { status: repo.status });
      return new Response(JSON.stringify({ permissions: { push: repo.push ?? true }, default_branch: repo.branch ?? 'main', full_name: repo.fullName ?? slug }));
    },
    prepareProject: (project) => {
      if (failsToPrepare.includes(project.name)) throw new Error('disk full');
      prepared.push(project.name);
    },
  });
  const notes = (stage: string): string[] => listEvents(db, 0, 1000).filter((event) => event.payload['stage'] === stage).map((event) => String(event.payload['note']));
  return { db, projects, prepared, repos, asked, outage, sync, notes, names: () => projects.map((project) => project.name) };
}

test('an active Workbench project with a pushable GitHub repo becomes a merge-only code project, whatever the repo URL form', async () => {
  const forms = ['git@github.com:kev/coffer.git', 'ssh://git@github.com/kev/coffer.git', 'https://github.com/kev/coffer', 'https://github.com/kev/coffer.git'];
  for (const form of forms) {
    const s = setup([listed('coffer', 'Coffer Money', form)]);
    await s.sync();
    await s.sync();
    assert.deepEqual(s.projects[1], { name: 'coffer-money', kind: 'code', workbenchProject: 'coffer', repo: 'https://github.com/kev/coffer.git', testCommand: [], deploy: { kind: 'none' } }, form);
    assert.equal(s.projects.length, 2, form);
    assert.deepEqual(s.prepared, ['coffer-money'], form);
  }
});

test('a project that cannot be added is skipped with one event per change and never pauses the GitHub token', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/coffer.git')]);
  const cases: Array<[Repo, RegExp]> = [
    [{ status: 404 }, /cannot push to kev\/coffer/],
    [{ push: false }, /cannot push to kev\/coffer/],
    [{ branch: 'master' }, /default branch of kev\/coffer is not main/],
  ];
  for (const [repo, reason] of cases) {
    s.repos.set('kev/coffer', repo);
    await s.sync();
    await s.sync();
    assert.deepEqual(s.names(), ['overpour']);
    assert.match(s.notes('workbench_project').at(-1) ?? '', reason);
  }
  assert.equal(s.notes('workbench_project').length, 2, 'repeated only when the reason changes');
  assert.equal(githubAuthPaused(s.db, new Date()), false);
  s.repos.delete('kev/coffer');
  await s.sync();
  assert.deepEqual(s.names(), ['overpour', 'coffer'], 'granting access later adds it');
});

test('a rejected token or a GitHub or Workbench outage keeps the current list and records no auth failure', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/coffer.git'), listed('map', 'matchamap', 'git@github.com:kev/matchamap.git')]);
  s.repos.set('kev/matchamap', { status: 404 });
  await s.sync();
  for (const status of [401, 403, 502]) {
    s.repos.set('kev/coffer', { status });
    await s.sync();
    assert.deepEqual(s.names(), ['overpour', 'coffer'], String(status));
  }
  s.outage.workbench = true;
  await s.sync();
  assert.deepEqual(s.names(), ['overpour', 'coffer']);
  assert.equal(githubAuthPaused(s.db, new Date()), false);
  assert.equal(s.notes('github_reach').length, 1, 'an unanswered check never rewrites the reach');
});

test('projects that must stay out are not added', async () => {
  const cases: Array<[string, WorkbenchProject]> = [
    ['paused', listed('coffer', 'coffer', 'git@github.com:kev/coffer.git', 'paused')],
    ['archived', listed('coffer', 'coffer', 'git@github.com:kev/coffer.git', 'archived')],
    ['intake', listed('intake', 'workbench-intake', 'git@github.com:kev/workbench-intake.git')],
    ['jonas-config by id', listed('infra', 'servers', 'git@github.com:kev/servers.git')],
    ['jonas-config by repo', listed('servers', 'servers', 'git@github.com:kev/Jonas-Config.git')],
    ['prototype by repo org', listed('precipebox086c', 'recipes', 'https://github.com/keg-protos/recipe-box.git')],
    ['prototype by name', listed('ptodays', 'proto-todays-date', 'https://github.com/kev/todays-date.git')],
    ['named by BULLPEN_EXCLUDED_PROJECTS', listed('tv', 'tv', 'git@github.com:kev/tv.git')],
    ['jem, which deploys on push', listed('jem', 'jem', 'git@github.com:kev/jem.git')],
    ['stuj, which deploys on push', listed('stuj', 'stuj', 'git@github.com:kev/stuj.git')],
    ['jem-site, by name', listed('jsite', 'jem-site', 'git@github.com:kev/other.git')],
    ['jem-site, by owner and repository', listed('other', 'Something', 'git@github.com:Vivisual-Diary/jem-site.git')],
    ['jem by name in another case', listed('other', 'Jem', 'git@github.com:kev/other.git')],
    ['BULLPEN_EXCLUDED_PROJECTS by id in another case', listed('tvx', 'x', 'git@github.com:kev/tvx.git')],
    ['BULLPEN_EXCLUDED_PROJECTS by name', listed('other', 'TV-But-Better', 'git@github.com:kev/other.git')],
    ['prototype by name in another case', listed('ptodays', 'Proto-todays-date', 'https://github.com/kev/todays-date.git')],
    ['jem repo under another id and name', listed('x', 'Something', 'git@github.com:kev/jem.git')],
    ['stuj name with trailing punctuation and space', listed('x', 'Stuj!! ', 'git@github.com:kev/x.git')],
    ['intake repo under another id and name', listed('x', 'ideas', 'git@github.com:kev/workbench-intake.git')],
    ['excluded owner/repo', listed('x', 'y', 'git@github.com:Kev/Secret-Thing.git')],
    ['excluded name with trailing punctuation', listed('x', 'tv-but-better. ', 'git@github.com:kev/x.git')],
    ['jonas-config name with trailing space', listed('x', 'Jonas Config ', 'git@github.com:kev/x.git')],
    ['prototype by repo name', listed('x', 'recipes', 'git@github.com:kev/proto-recipes.git')],
    ['prototype name with leading space', listed('x', ' Proto recipes', 'git@github.com:kev/x.git')],
    ['no repo', listed('coffer', 'coffer', undefined)],
    ['not on GitHub', listed('coffer', 'coffer', 'https://git.example.test/kev/coffer.git')],
    ['same Workbench id as a file entry', listed('pour', 'other', 'git@github.com:kev/other.git')],
    ['same name as a file entry', listed('other', 'Overpour', 'git@github.com:kev/other.git')],
    ['same repo as a file entry', listed('other', 'other', 'git@github.com:kev/overpour.git')],
  ];
  for (const [name, project] of cases) {
    const s = setup([project], ['tv', 'TVX', 'tv-but-better', 'kev/secret-thing']);
    await s.sync();
    assert.deepEqual(s.projects, [FILE_PROJECT], name);
  }
});

test('a ticket prefix a file entry already uses is not taken twice', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/coffer.git')]);
  s.projects[0] = { ...FILE_PROJECT, ticketPrefix: 'COFFER' };
  await s.sync();
  assert.deepEqual(s.names(), ['overpour']);
});

test('a protected project is never added: it has to be in the projects file', async () => {
  const s = setup([listed('bench', 'wb', 'git@github.com:kev/wb.git'), listed('agentconfig', 'agents', 'git@github.com:kev/agents.git'), listed('other', 'kegclaude', 'git@github.com:kev/other.git')]);
  await s.sync();
  assert.deepEqual(s.names(), ['overpour']);
  assert.ok(s.notes('workbench_project').every((text) => /protected project, so it must be in the projects file/.test(text)));
});

test('an exclusion also applies to the repository GitHub answers with', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/coffer.git')], ['kev/hidden']);
  s.repos.set('kev/coffer', { fullName: 'kev/hidden' });
  await s.sync();
  assert.deepEqual(s.names(), ['overpour']);
  assert.match(s.notes('workbench_project').at(-1) ?? '', /excluded repository kev\/hidden/);
});

test('the default token\'s reach is one event, repeated only when it changes, with a warning when it reaches jonas-config', async () => {
  const s = setup([listed('infra', 'jonas-config', 'git@github.com:kev/jonas-config.git'), listed('map', 'matchamap', 'git@github.com:kev/matchamap.git', 'paused')]);
  s.repos.set('kev/matchamap', { status: 404 });
  await s.sync();
  await s.sync();
  assert.deepEqual(s.notes('github_reach'), ['the default GitHub token can push to: kev/jonas-config. It cannot push to: kev/matchamap.']);
  assert.equal(s.notes('jonas_config_reach').length, 1);
  assert.deepEqual(s.names(), ['overpour']);
  s.repos.set('kev/jonas-config', { push: false });
  s.repos.delete('kev/matchamap');
  await s.sync();
  assert.equal(s.notes('github_reach').at(-1), 'the default GitHub token can push to: kev/matchamap. It cannot push to: kev/jonas-config.');
  assert.equal(s.notes('jonas_config_reach').length, 1);
  assert.doesNotMatch(JSON.stringify(listEvents(s.db, 0, 1000)), new RegExp(TOKEN));
});

test('a second project cannot reach a guarded repository, or one another project claims', async () => {
  const cases: Array<[string, WorkbenchProject[]]> = [
    ['bullpen', [listed('mirror', 'mirror', 'git@github.com:kev/bullpen.git')]],
    ['workbench', [listed('mirror', 'mirror', 'git@github.com:kev/Workbench.git')]],
    ['kegclaude', [listed('mirror', 'mirror', 'git@github.com:kev/kegclaude.git')]],
    ['open-volleyball', [listed('mirror', 'mirror', 'git@github.com:kev/open-volleyball-analysis.git')]],
    ['two claims on one repo', [listed('coffer', 'coffer', 'git@github.com:kev/coffer.git'), listed('copy', 'copy', 'https://github.com/kev/coffer')]],
    ['a paused claim still counts', [listed('coffer', 'coffer', 'git@github.com:kev/coffer.git', 'paused'), listed('copy', 'copy', 'https://github.com/kev/coffer')]],
  ];
  for (const [name, catalog] of cases) {
    const s = setup(catalog);
    await s.sync();
    assert.deepEqual(s.names(), ['overpour'], name);
  }
});

test('a repo_url GitHub answers with another repository is skipped, and a redirect to jonas-config is warned about', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/old-name.git')]);
  s.repos.set('kev/old-name', { fullName: 'kev/jonas-config' });
  await s.sync();
  assert.deepEqual(s.names(), ['overpour']);
  assert.match(s.notes('workbench_project').at(-1) ?? '', /excluded repository kev\/jonas-config/);
  assert.equal(s.notes('jonas_config_reach').length, 1);
});

test('one project whose folders cannot be prepared does not stop the others', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/coffer.git'), listed('map', 'matchamap', 'git@github.com:kev/matchamap.git')], [], ['coffer']);
  await s.sync();
  assert.deepEqual(s.names(), ['overpour', 'matchamap']);
  assert.ok(s.notes('workbench_project').some((text) => /coffer is not run by Bullpen: its folders could not be prepared: disk full/.test(text)));
});

test('a renamed repository cannot be taken by another project under its new name', async () => {
  const cases = [
    ['openvball', 'open-volleyball', 'kev/open-volleyball-analysis'],
    ['jem', 'jem', 'kev/jem'],
  ] as const;
  for (const [id, name, old] of cases) {
    const s = setup([listed(id, name, `git@github.com:${old}.git`), listed('other', 'other', 'git@github.com:kev/renamed.git')]);
    s.repos.set(old, { fullName: 'kev/renamed' });
    await s.sync();
    assert.deepEqual(s.names(), ['overpour'], id);
    assert.ok(s.notes('workbench_project').some((text) => text.includes(`other is not run by Bullpen: kev/renamed is also claimed by ${id}`)), id);
  }
});

test('nothing is added while the repository of a held, excluded or protected project cannot be checked', async () => {
  const guarded = [['openvball', 'open-volleyball'], ['jem', 'jem'], ['agentconfig', 'agents']] as const;
  for (const [id, name] of guarded) {
    const s = setup([listed(id, name, 'git@github.com:kev/old-slug.git'), listed('other', 'other', 'git@github.com:kev/renamed.git')]);
    s.repos.set('kev/old-slug', { status: 502 });
    await s.sync();
    assert.deepEqual(s.names(), ['overpour'], id);
    s.repos.set('kev/old-slug', { fullName: 'kev/renamed' });
    await s.sync();
    assert.deepEqual(s.names(), ['overpour'], id);
  }
});

test('an outage on an ordinary project\'s repository does not hold up the others', async () => {
  const s = setup([listed('coffer', 'coffer', 'git@github.com:kev/coffer.git'), listed('map', 'matchamap', 'git@github.com:kev/matchamap.git')]);
  s.repos.set('kev/coffer', { status: 502 });
  await s.sync();
  assert.deepEqual(s.names(), ['overpour', 'matchamap']);
});

test('a paused or archived project whose repository cannot be checked does not hold up the others', async () => {
  for (const status of ['paused', 'archived'] as const) {
    const s = setup([listed('old', 'old', 'git@github.com:kev/old-slug.git', status), listed('other', 'other', 'git@github.com:kev/renamed.git')]);
    s.repos.set('kev/old-slug', { status: 403 });
    await s.sync();
    assert.deepEqual(s.names(), ['overpour', 'other'], status);
  }
});

test('a guarded block that clears is noted once, and only after a block', async () => {
  const s = setup([listed('jem', 'jem', 'git@github.com:kev/jem.git')]);
  const blocks = (): string[] => s.notes('workbench_project').filter((text) => /can be checked|checked again/.test(text));
  await s.sync();
  assert.deepEqual(blocks(), []);
  s.repos.set('kev/jem', { status: 403 });
  await s.sync();
  s.repos.set('kev/jem', {});
  await s.sync();
  await s.sync();
  assert.deepEqual(blocks().map((text) => /checked again/.test(text)), [false, true]);
});
