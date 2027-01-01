/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { describe, it, expect, vi } from 'vitest';
import { makeFunctionReference } from 'convex/server';
import { withDocumentBudget } from '../scripts/perf-metrics.mjs';
import schema from './schema';
import reviewR6 from './fixtures/explain-review-r6.json';
import reviewR5 from './fixtures/explain-review-r5.json';
import reviewR4 from './fixtures/explain-review-r4.json';
import UNSUPPORTED_FORMS from './fixtures/unsupported-shell.json';
import {explanationBytes,EXPLAIN_OUTPUT_LIMITS} from './_explainBounds';
import reviewFixture from './fixtures/explain-review.json';
import symbolLayouts from '../ingestion/tests/fixtures/symbol-layouts.json';
import { optionFlagRows } from './_optionFlags';
import { insertSymbols, type SymbolInput } from './_symbols';
import { api, internal } from './_generated/api';
const modules = import.meta.glob('./**/*.ts');
const reference = makeFunctionReference<'query'>('explain:explain');

const tar = [
  { flags: '-x, --extract', anchorId: 'extract', description: 'Extract files from an archive.' },
  { flags: '-z, --gzip', anchorId: 'gzip', description: 'Filter the archive through gzip.' },
  { flags: '-v, --verbose', anchorId: 'verbose', description: 'List processed files.' },
  { flags: '-f, --file', anchorId: 'file', argument: 'ARCHIVE', description: 'Use archive file ARCHIVE.' },
  { flags: '-C, --directory', anchorId: 'directory', argument: 'DIR', description: 'Change to directory DIR.' },
];
export async function explainFixture(documentsRead = 258, review = false) {
  const t = convexTest({ schema, modules, transactionLimits: { documentsRead } });
  await t.run(async ctx => {
    for (const distro of ['debian', 'freebsd'] as const) {
      const releaseId = await ctx.db.insert('datasetReleases', { distro, datasetReleaseId: distro, locale: 'en', imageRef: 'fixture', imageDigest: 'fixture', ingestedAt: '2026-10-28', pageCount: 10 });
      await ctx.db.insert('activeReleases', { stage: 'prod', locale: 'en', distro, releaseId, datasetReleaseId: distro, activatedAt: '2026-10-28' });
      const specs = [
        { name: 'tar', section: '1', options: tar },
        { name: 'find', section: '1', options: [
          {flags:'-L',anchorId:'follow'},{flags:'-P',anchorId:'nofollow'},{flags:'-H',anchorId:'commandfollow'}, { flags: '-name', anchorId: 'name', argument: 'PATTERN' }, { flags: '-mtime', anchorId: 'mtime', argument: 'N' },
          { flags: '-print0', anchorId: 'print0' }, { flags: '-delete', anchorId: 'delete' }, { flags: '-exec', anchorId: 'exec', argument: 'COMMAND' },
        ] },
        { name: 'xargs', section: '1', options: [{ flags: '-0', anchorId: 'null' },{flags:'-p, --interactive',anchorId:'prompt'},{flags:'-I',anchorId:'replace',argument:'REPLACE'}] },
        { name: 'rm', section: '1', options: [{ flags: '-f, --force', anchorId: 'force' }, { flags: '-r', anchorId: 'recursive' }, {flags:'-i',anchorId:'interactive'}, {flags:'--one-file-system',anchorId:'filesystem'},{flags:'-I',anchorId:'interactive-once'}, {flags:'--interactive[=WHEN]',anchorId:'interactive-long'}] },
        { name: 'git', section: '1', options: [{ flags: '-C', anchorId: 'chdir', argument: 'DIR' }] },
        { name: 'git-rebase', section: '1', options: [] },
        { name: 'git-commit', section: '1', options: [{ flags: '-m, --message', anchorId: 'message', argument: 'MESSAGE' }] },
        {name:'systemctl', section:'1', options:[]},
        { name: 'ip', section: '8', options: [] }, { name: 'ip-address', section: '8', options: [] }, {name:'ip-addrlabel', section:'8',options:[]},
        {name:'ssh', section:'1',options:[]}, {name:'ssh-add',section:'1',options:[]},
        {name:'openssl',section:'1ssl',options:[]}, {name:'openssl-x509',section:'1ossl',options:[]},
        {name:'cp',section:'1',options:[{flags:'-v',anchorId:'verbose'}]}, {name:'ls',section:'1',options:[{flags:'-n',anchorId:'numeric'}]},
        ...['timeout','nice','nohup','time','command','exec','doas','echo'].map(name=>({name,section:'1',options:[]})),
        {name:'dd',section:'1',options:[]},
        {name:'truncate',section:'1',options:[{flags:'-s, --size',argument:'SIZE',anchorId:'size'}]},
        {name:'mke2fs',section:'8',options:[{flags:'-n',anchorId:'dry-run'}, {flags:'-L',anchorId:'label',argument:'LABEL'}]},
        {name:'shred',section:'1',options:[]},
        {name:'rsync',section:'1',options:[{flags:'-a',anchorId:'archive'},{flags:'--delete',anchorId:'delete'}, {flags:'-n, --dry-run',anchorId:'dry-run'}]},
        {name:'git-clean',section:'1',options:[...['f','n','d','i','x','X'].map(f=>({flags:`-${f}`,anchorId:f})),{flags:'--dry-run',anchorId:'dry'},{flags:'-e',anchorId:'exclude',argument:'PATTERN'}]},
        { name: 'mysql', section: '1', options: [{ flags: '-u, --user', anchorId: 'user', argument: 'USER' }] },
        { name: 'bash', section: '1', options: [] },
        { name: 'sudo', section: '1', options: [{ flags: '-u', anchorId: 'user', argument: 'USER' },{flags:'-i',anchorId:'login'},...['l','v','k','K','e'].map(f=>({flags:`-${f}`,anchorId:`mode-${f}`}))] },
        { name: 'env', section: '1', options: [] },
        { name: 'ssh_config', section: '5', options: [] }, { name: 'systemd.service', section: '5', options: [] },
        { name: 'errno', section: '3', options: [] },
        { name: 'bounded', section: '1', options: Array.from({length: 100}, (_, i) => ({ flags: `--limit${i}`, anchorId: `limit${i}` })) },
      ];
      if(review) for(const page of reviewFixture.pages) {
        if(!specs.some(spec=>spec.name===page.name && spec.section===page.section)) specs.push({...page,options:page.options.map(row=>({...row,argument:row.argument ?? undefined}))});
      }
      const release = (await ctx.db.get(releaseId))!;
      for (const spec of specs) {
        const pageId = await ctx.db.insert('manPages', { name: spec.name, section: spec.section, releaseId, datasetReleaseId: distro, externalId: spec.name, locale: 'en', distro, sitemapPage: 1, title: `${spec.name}(${spec.section})`, description: `Manual for ${spec.name}`, sourcePath: spec.name, contentSha256: spec.name, hasParseWarnings: false });
        await ctx.db.insert('manPageSearchDocuments', { pageId, releaseId, datasetReleaseId: distro, name: spec.name, nameNorm: spec.name, section: spec.section, title: `${spec.name}(${spec.section})`, description: `Manual for ${spec.name}`, descNorm: '', searchText: '', snippetText: '' });
        for (const row of optionFlagRows((review ? reviewFixture.pages.find(page=>page.name===spec.name && page.section===spec.section)?.options : null) ?? spec.options)) await ctx.db.insert('manPageOptionFlags', { ...row, releaseId, pageId, nameNorm: spec.name, section: spec.section, anchorId: `${distro}-${row.anchorId}` });
        const symbols: SymbolInput[] = [];
        if (/^(git|ip|openssl)-/.test(spec.name)) symbols.push({ term: spec.name.replace('-', ' '), anchorId: '', excerpt: `Subcommand ${spec.name}`, kind: 'subcommand' });
        if(spec.name==='git') symbols.push({term:'git commit',anchorId:'commands',excerpt:'Parent command definition',kind:'subcommand'});
        if(spec.name==='systemctl') symbols.push(...symbolLayouts.find(layout=>layout.name==='systemctl')!.symbols.map(row=>({...row,kind:'subcommand' as const})));
        if (spec.name === 'ssh_config') symbols.push({ term: 'ForwardAgent', anchorId: 'ForwardAgent', excerpt: 'Forward authentication agent connections.', kind: 'config' });
        if (spec.name === 'systemd.service') symbols.push({ term: 'ExecStart=', anchorId: 'ExecStart', excerpt: 'Commands executed when this service starts.', kind: 'config' });
        if (spec.name === 'errno') symbols.push({ term: 'ENOSPC', anchorId: 'enospc', excerpt: 'No space left on device.', kind: 'errors' });
        if (spec.name === 'bash') for (const kind of ['pipeline', 'redirect', 'quoting', 'glob', 'substitution', 'subshell', 'list', 'assignment', 'expansion', 'processSubstitution']) symbols.push({ term: `shell:${kind}`, anchorId: `real-${kind}`, excerpt: `Shell ${kind}`, kind: 'shell' });
        if(spec.name==='mke2fs') await ctx.db.insert('manPageAliases',{releaseId,datasetReleaseId:distro,name:'mkfs.ext4',section:'8',targetName:'mke2fs',targetSection:'8'});
        await insertSymbols(ctx, release, pageId, { ...spec, title: `${spec.name}(${spec.section})`, description: `Manual for ${spec.name}` }, symbols);
      }
    }
  });
  return t;
}
const explain = (t: Awaited<ReturnType<typeof explainFixture>>, cmd: string, distro = 'debian') => t.query(reference, { distro, cmd });
describe('bounded explain resolution', () => {
  it('uses one summary per cited manual for HTML and leaves the API tokens unchanged', async () => {
    const t = await explainFixture();
    const distro = 'debian' as const;
    const anchors = { tar: ['extract', 'gzip', 'verbose', 'file', 'directory'], find: ['name', 'mtime', 'print0'], xargs: ['null'], rm: ['force'] };
    await t.run(async ctx => {
      const releaseId = (await ctx.db.query('activeReleases').withIndex('by_stage_and_locale_and_distro',
        q => q.eq('stage', 'prod').eq('locale', 'en').eq('distro', distro)).unique())!.releaseId;
      await ctx.db.patch(releaseId, { derivedCompletedKey: 'ready' });
      for (const [name, ids] of Object.entries(anchors)) {
        const page = (await ctx.db.query('manPages').withIndex('by_releaseId_and_name_and_section',
          q => q.eq('releaseId', releaseId).eq('name', name).eq('section', '1')).unique())!;
        await ctx.db.patch(page._id, { optionSignatureHash: name });
        const rows = ids.map(id => [`debian-${id}`, 'aap']);
        await ctx.db.insert('manPageDerived', {
          releaseId, pageId: page._id, name, section: '1', locale: 'en', distro, key: 'ready',
          sourceContentSha256: page.contentSha256, sourceSignatureHash: name,
          summaryJson: JSON.stringify({ version: 2, portability: { systems: [], rows, total: rows.length } }),
        });
      }
    });
    for (const [cmd, names, reads] of [
      ['tar -xzvf backup.tar.gz -C /srv/www', ['tar'], 8],
      ["find . -name '*.log' -mtime +7 -print0 | xargs -0 rm -f", ['find', 'xargs', 'rm'], 12],
    ] as const) {
      const data = await withDocumentBudget(() => t.query(api.explain.explain, { distro, cmd }), reads);
      const html = await withDocumentBudget(() => t.query(api.explain.explainPage, { distro, cmd }), reads + names.length);
      expect(html.data).toEqual(data);
      expect(data.stages.flatMap(stage => stage.tokens).every(token => token.portability === null)).toBe(true);
      expect(html.portability).toEqual(await Promise.all(names.map(async name => [
        `${name}(1)`, await t.query(api.portability.getCells, { distro, name, section: '1', anchors: anchors[name].map(id => `debian-${id}`) }),
      ])));
    }
    // Three different enrichment failures must leave find's cells and every definition intact.
    await t.run(async ctx => {
      const rows = await ctx.db.query('manPageDerived').take(4);
      const summary = (name: string) => rows.find(row => row.name === name)!;
      await ctx.db.patch(summary('tar')._id, { summaryJson: 'invalid' });
      const { _id, _creationTime, ...duplicate } = summary('xargs');
      await ctx.db.insert('manPageDerived', duplicate);
      const rm = summary('rm');
      const flag = await ctx.db.query('manPageOptionFlags').withIndex('by_pageId_and_flag',
        q => q.eq('pageId', rm.pageId).eq('flag', '-f')).first();
      await ctx.db.patch(flag!._id, { anchorId: '$reserved' });
      await ctx.db.patch(rm._id, {
        summaryJson: JSON.stringify({ version: 2, portability: { systems: [], rows: [['$reserved', 'aap']], total: 1 } }),
      });
    });
    const cmd = 'tar -xz | find . -print0 | xargs -0 rm -f; ls -n';
    const html = await t.query(api.explain.explainPage, { distro, cmd });
    expect(html.data).toEqual(await explain(t, cmd));
    expect(html.portability.map(([key]) => key)).toEqual(['tar(1)', 'find(1)', 'xargs(1)', 'rm(1)']);
    expect(html.portability[0][1]).toBeNull();
    expect(html.portability[1][1]?.cells).toEqual({ 'debian-print0': 'aap' });
    expect(html.portability[2][1]).toBeNull();
    expect(html.portability[3][1]).toBeNull();
  });

  it('resolves both bake-off commands with argument boundaries, exact anchors and excerpts', async () => {
    const t = await explainFixture(40);
    const archive = await explain(t, 'tar -xzvf backup.tar.gz -C /srv/www');
    expect(archive.stages[0].tokens.filter((t: {kind: string}) => t.kind === 'option').map((t: {anchor: string}) => t.anchor)).toEqual(['debian-extract', 'debian-gzip', 'debian-verbose', 'debian-file', 'debian-directory']);
    expect(archive.stages[0].tokens.filter((t: {kind: string}) => t.kind === 'optionArgument').map((t: {value: string}) => t.value)).toEqual(['backup.tar.gz', '/srv/www']);
    expect(archive.stages[0].tokens[1].excerpt).toBe('Extract files from an archive.');
    const pipeline = await explain(t, "find . -name '*.log' -mtime +7 -print0 | xargs -0 rm -f");
    expect(pipeline.stages.map((s: {tokens: {kind: string;value: string}[]}) => s.tokens.find(t => t.kind === 'command')?.value)).toEqual(['find', 'xargs', 'rm']);
    expect(pipeline.stages[0].tokens.find((t: {value: string}) => t.value === '|').shell.anchor).toBe('real-pipeline');
    expect(pipeline.stages[2].destructive[0].description).toContain('rm deletes files.');
    expect(pipeline.shareUrl).toBe(`/explain?cmd=${encodeURIComponent(pipeline.input)}`);
    expect(pipeline.diagnostics).toEqual([]);
  });
  it('respects alias targetPackage instead of borrowing canonical options and symbols', async () => {
    const t = await explainFixture(30);
    await t.run(async ctx => {
      const active = await ctx.db.query('activeReleases').withIndex('by_stage_and_locale_and_distro', q => q.eq('stage', 'prod').eq('locale', 'en').eq('distro', 'debian')).unique();
      const page = await ctx.db.query('manPages').withIndex('by_releaseId_and_name_and_section', q => q.eq('releaseId', active!.releaseId).eq('name', 'git-commit').eq('section', '1')).unique();
      await ctx.db.patch(page!._id, {sourcePackage:'canonical'});
      for (const targetPackage of ['canonical', 'alternate']) {
        await ctx.db.insert('manPageAliases', {releaseId:active!.releaseId, datasetReleaseId:'debian', name:`g${targetPackage}`, section:'1', targetName:'git-commit', targetSection:'1', targetPackage});
      }
    });
    expect((await explain(t, 'gcanonical -m message')).stages[0].tokens[0].page).toMatchObject({name:'git-commit'});
    const alternate = await explain(t, 'galternate -m message');
    expect(alternate.stages[0].tokens[0].page).toBeNull();
    expect(alternate.stages[0].tokens.every((token: {page: unknown; anchor: unknown}) => token.page === null && token.anchor === null)).toBe(true);
  });
  it('resolves subcommands, distro variants, attached values and real find flags', async () => {
    const t = await explainFixture(30);
    for (const [cmd, name] of [['git commit -m "message"', 'git-commit'], ['ip addr', 'ip-address'], ['openssl x509', 'openssl-x509']]) {
      const result = await explain(t, cmd);
      expect(result.stages[0].tokens.find((t: {kind: string}) => t.kind === 'subcommand').page.name).toBe(name);
    }
    await t.run(async ctx => {
      const active = await ctx.db.query('activeReleases').withIndex('by_stage_and_locale_and_distro', q => q.eq('stage', 'prod').eq('locale', 'en').eq('distro', 'debian')).unique();
      await ctx.db.insert('manPageAliases', {releaseId: active!.releaseId, datasetReleaseId: 'debian', name: 'gcommit', section: '1', targetName: 'git-commit', targetSection: '1'});
    });
    expect((await explain(t, 'gcommit -m message')).stages[0].tokens[0].page.name).toBe('git-commit');
    const global = await explain(t, 'git -C /repo commit -m message');
    expect(global.stages[0].tokens.find((t: {value: string}) => t.value === '-C')).toMatchObject({ page: {name: 'git'}, anchor: 'debian-chdir' });
    expect(global.stages[0].tokens.find((t: {kind: string}) => t.kind === 'subcommand').page.name).toBe('git-commit');
    for (const cmd of ['mysql -uroot', 'mysql --user=root']) {
      const result = await explain(t, cmd, 'freebsd');
      expect(result.stages[0].tokens[1]).toMatchObject({ kind: 'option', anchor: 'freebsd-user', takesArgument: true, page: { distro: 'freebsd' } });
      expect(result.stages[0].tokens[2]).toMatchObject({ kind: 'optionArgument', value: 'root' });
    }
    expect((await explain(t, 'find . -name "*.log"')).stages[0].tokens.find((t: {value: string}) => t.value === '-name').anchor).toBe('debian-name');
  });
  it('resolves subcommand manuals in old releases without symbol rows', async () => {
    const t = await explainFixture();
    await t.run(async ctx => { for (const row of await ctx.db.query('manPageSymbols').take(100)) await ctx.db.delete(row._id); });
    for (const cmd of ['git commit -m message', 'ip addr']) {
      expect((await explain(t, cmd)).stages[0].tokens.some((token: {kind: string}) => token.kind === 'subcommand')).toBe(true);
    }
  });
  it('leaves unknowns and unsupported syntax honest, never consumes option-like operands after --', async () => {
    const t = await explainFixture();
    const result = await explain(t, 'missing -f | tar -- -x');
    expect(result.stages[0].tokens[0]).toMatchObject({ kind: 'unknown', page: null });
    expect(result.stages[1].tokens.at(-1)).toMatchObject({ kind: 'argument', value: '-x', anchor: null });
    for (const cmd of ['rm -f=invalid', 'find . -name -delete', 'tar -f --remove-files', 'rm -f --help']) {
      expect((await explain(t, cmd)).stages.flatMap((s: {destructive: unknown[]}) => s.destructive), cmd).toEqual([]);
    }
    const unknown = await explain(t, 'tar -Qxf');
    expect(unknown.stages[0].tokens.filter((t: {kind: string}) => t.kind === 'option')).toEqual([]);
    expect((await explain(t, "rm -rf 'unfinished")).stages[0].destructive).toEqual([]);
  });
  it('bounds long adversarial lines and only uses the production distro pointer', async () => {
    const t = await explainFixture(66);
    const result = await explain(t, 'bounded ' + Array.from({length: 100}, (_, i) => `--limit${i}`).join(' '));
    expect(result.diagnostics).toContain('Resolution lookup limit reached');
    expect(result.stages[0].tokens).toHaveLength(101);
    expect(result.stages[0].tokens.filter((token: {kind: string}) => token.kind === 'option')).toHaveLength(63);
    await expect(t.query(reference, { distro: 'debian', cmd: 'ls', stage: 'staging' })).rejects.toThrow();
    await expect(explain(t, 'x'.repeat(4097))).rejects.toThrow('EXPLAIN_INPUT_TOO_LONG');
  });
});
describe('symbol search and ranking', () => {
  it('returns exact definition anchors without content reads and respects distro and section', async () => {
    const t = await explainFixture(12);
    await t.run(async ctx => {
      const active = await ctx.db.query('activeReleases').withIndex('by_stage_and_locale_and_distro', q => q.eq('stage', 'prod').eq('locale', 'en').eq('distro', 'freebsd')).unique();
      const doc = await ctx.db.query('manPageSearchDocuments').withIndex('by_releaseId_and_nameNorm', q => q.eq('releaseId', active!.releaseId).eq('nameNorm', 'errno')).first();
      await ctx.db.patch(doc!._id, {descNorm: 'enospc'});
    });
    for (const [q, name, anchor] of [['ForwardAgent', 'ssh_config', 'ForwardAgent'], ['ExecStart=', 'systemd.service', 'ExecStart'], ['ENOSPC', 'errno', 'enospc'], ['git commit', 'git-commit', '']]) {
      const result = await t.query(api.queries.search, { distro: 'freebsd', q, section: null, limit: 20, offset: 0 });
      expect(result.results[0]).toMatchObject({ name, ...(anchor ? {anchorId: anchor} : {}) });
      expect(result.suggestions).toEqual([]);
    }
    expect((await t.query(api.queries.search, { distro: 'debian', q: 'ForwardAgent', section: '1', limit: 20, offset: 0 })).results).toEqual([]);
  });
  it('caps dense symbol hits at eight rows', async () => {
    const t = await explainFixture(10);
    await t.run(async ctx => {
      const source = await ctx.db.query('manPageSymbols').first();
      const { _id, _creationTime, ...row } = source!; void _id; void _creationTime;
      const page = await ctx.db.get(row.pageId);
      const {_id: id, _creationTime: created, ...fields} = page!; void id; void created;
      for (let i = 0; i < 30; i++) {
        const pageId = await ctx.db.insert('manPages', {...fields, name: `dense${i}`, externalId: `dense${i}`});
        await ctx.db.insert('manPageSymbols', { ...row, pageId, term: 'DENSE', termNorm: 'dense', name: `dense${i}` });
      }
    });
    const result = await t.query(api.queries.search, { distro: 'debian', q: 'DENSE', section: null, limit: 20, offset: 0 });
    expect(result.results).toHaveLength(8);
  });
  it('puts commands before library sections on ties and exact names before their long tail', async () => {
    const t = await explainFixture();
    await t.run(async ctx => {
      const original = await ctx.db.query('manPageSearchDocuments').first();
      const {_id, _creationTime, ...row} = original!;void _id;void _creationTime;
      const originalPage = await ctx.db.get(row.pageId);
      const { _id: pageId, _creationTime: created, ...pageFields } = originalPage!; void pageId; void created;
      for (const [name, section] of [['lookup', '3'], ['lookup', '8'], ['lookup', '1'], ['lookup_tail', '1'], ['lookup-long', '1']]) {
        const pageId = await ctx.db.insert('manPages', { ...pageFields, name, section, externalId: `${name}-${section}` });
        await ctx.db.insert('manPageSearchDocuments', { ...row, pageId, name, nameNorm: name, section, descNorm: '' });
      }
    });
    const result = await t.query(api.queries.search, { distro: 'debian', q: 'lookup', section: null, limit: 20, offset: 0 });
    expect(result.results.slice(0,3).map(t => t.section)).toEqual(['1', '8', '3']);
    expect(result.results.slice(0,3).every(t => t.name === 'lookup')).toBe(true);
  });
  it('breaks name-prefix ties by popularity, after exact names and before the long tail (#397)', async () => {
    const t = await explainFixture();
    await t.run(async ctx => {
      const original = await ctx.db.query('manPageSearchDocuments').first();
      const {_id, _creationTime, ...row} = original!;void _id;void _creationTime;
      const originalPage = await ctx.db.get(row.pageId);
      const { _id: pageId, _creationTime: created, ...pageFields } = originalPage!; void pageId; void created;
      for (const [name, popularityScore] of [['pop', 0], ['popa', 10], ['popular', 5000], ['pop_tail', 9000], ['popb', 2000]] as const) {
        const pageId = await ctx.db.insert('manPages', { ...pageFields, name, section: '1', externalId: name, popularityScore });
        await ctx.db.insert('manPageSearchDocuments', { ...row, pageId, name, nameNorm: name, section: '1', descNorm: '', popularityScore });
      }
    });
    const result = await t.query(api.queries.search, { distro: 'debian', q: 'pop', section: null, limit: 20, offset: 0 });
    expect(result.results.map(hit => hit.name)).toEqual(['pop', 'popular', 'popb', 'popa', 'pop_tail']);
  });
});

describe('stable prefix pagination', () => {
  it('returns every page once, matching a full sort for mixed sections, lengths and descriptions', async () => {
    const t = await explainFixture();
    await t.run(async ctx => {
      const original = await ctx.db.query('manPageSearchDocuments').first();
      const {_id, _creationTime, ...row} = original!; void _id; void _creationTime;
      const page = await ctx.db.get(row.pageId);
      const {_id: id, _creationTime: created, ...fields} = page!; void id; void created;
      for (let i = 0; i < 40; i++) {
        const name = `lx${String(i).padStart(2,'0')}${i % 3 ? '_long_tail' : ''}`, section = ['3','8','1'][i % 3];
        const pageId = await ctx.db.insert('manPages', {...fields, name, section, externalId: name});
        const doc = {...row, pageId, name, nameNorm: name, section, descNorm: i % 2 ? 'lx' : ''};
        await ctx.db.insert('manPageSearchDocuments', doc);
        if (i === 20) await ctx.db.insert('manPageSearchDocuments', doc);
        if (i === 0) await ctx.db.insert('manPageSymbols', {
          pageId, releaseId: row.releaseId, name, section, title: name, description: '', kind: 'config',
          term: 'lx', termNorm: 'lx', anchorId: 'lx-def', excerpt: 'meaning',
        });
      }
      const pageId = await ctx.db.insert('manPages', {...fields, name: 'other', externalId: 'other'});
      await ctx.db.insert('manPageSearchDocuments', {...row, pageId, name: 'other', nameNorm: 'other', descNorm: 'lx'});
    });
    const query = (limit: number, offset: number) => t.query(api.queries.search, {distro:'debian',q:'lx',section:null,limit,offset});
    // Two release reads, 15 prefixes, one symbol. Descriptions matter only at the tail.
    const first = await withDocumentBudget(() => query(10, 0), 18);
    expect(first.results).toContainEqual(expect.objectContaining({name: 'lx00', anchorId: 'lx-def'}));
    expect(first.nextOffset).toBe(10);
    // The duplicate makes 41 prefix rows but only 40 pages. An exact fill
    // still needs the description index to prove another page exists.
    expect(await query(40, 0)).toMatchObject({ hasMore: true, nextOffset: 40 });
    // At offset 26, one distinct prefix beyond the next 13 suffices.
    // Two release reads, 41 prefix rows and one symbol, no descriptions.
    const third = await withDocumentBudget(() => query(13, 26), 44);
    expect(third).toMatchObject({ hasMore: true, nextOffset: 39 });
    const full = (await query(50,0)).results.map(r => `${r.name}(${r.section})`);
    expect(full).toHaveLength(41);
    expect(full.at(-1)).toMatch(/^other\(/);
    expect(third.results.map(r => `${r.name}(${r.section})`)).toEqual(full.slice(26, 39));
    for (const size of [10,7,13]) {
      const pages: string[] = [];
      for (let offset=0; offset<full.length; offset+=size) pages.push(...(await query(size,offset)).results.map(r => `${r.name}(${r.section})`));
      expect(pages).toEqual(full);
      expect(new Set(pages).size).toBe(full.length);
    }
  });
});

describe('review regressions: explanation semantics', () => {
  it.each([
    ['timeout 5 cp -v a b','cp','-v'],['nice ls -n dir','ls','-n'],['nohup cp -v a b','cp','-v'],
    ['/usr/bin/time -f format cp -v a b','cp','-v'], ['timeout -s TERM -k 1 5 cp -v a b','cp','-v'], ['nice -n 5 cp -v a b','cp','-v'], ['exec -a name cp -v a b','cp','-v'], ['doas -u root cp -v a b','cp','-v'],['command cp -v a b','cp','-v'],['exec cp -v a b','cp','-v'],['doas cp -v a b','cp','-v'],
  ])('unwraps %s with wrapper-specific operands', async (cmd, name, flag) => {
    const result=await explain(await explainFixture(),cmd);
    const token=result.stages.flatMap((s: {tokens: {value:string;page:{name:string}}[]})=>s.tokens).find((t:{value:string})=>t.value===flag);
    expect(token.page.name).toBe(name);
  });
  it('guards combined sudo shell flags, rejects git abbreviations and unrelated hyphen pages', async()=>{
    const t=await explainFixture();
    const process = await explain(t,'echo <(ls)');
    expect(process.stages[0].tokens.find((token:{value:string})=>token.value==='<(ls)').shell.anchor).toBe('real-processSubstitution');
    const sudo=await explain(t,'sudo -iu root rm -rf /');
    expect(sudo.diagnostics.join(' ')).toContain('Cannot statically unwrap sudo');
    expect(sudo.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
    expect(sudo.stages[0].tokens.find((x:{value:string})=>x.value==='root').kind).toBe('optionArgument');
    expect((await explain(t,'git rebas')).stages[0].tokens.at(-1).kind).toBe('unknown');
    expect((await explain(t,'ssh add')).stages[0].tokens.at(-1)).toMatchObject({kind:'argument',page:null});
  });

});

it('clips astral symbol excerpts in UTF-16 without failing an ingest batch', async () => {
  const t = await explainFixture();
  await t.run(async ctx => {
    const active = await ctx.db.query('activeReleases').withIndex('by_stage_and_locale_and_distro', q => q.eq('stage','prod').eq('locale','en').eq('distro','debian')).unique();
    const release = (await ctx.db.get(active!.releaseId))!;
    const page = (await ctx.db.query('manPages').withIndex('by_releaseId_and_name_and_section', q => q.eq('releaseId',release._id).eq('name','ssh_config')).first())!;
    await insertSymbols(ctx,release,page._id,page,[{term:'Unicode',anchorId:'unicode',excerpt:'a'.repeat(159)+'😀',kind:'config'}]);
    const row = await ctx.db.query('manPageSymbols').withIndex('by_releaseId_and_termNorm', q=>q.eq('releaseId',release._id).eq('termNorm','unicode')).first();
    expect(row!.excerpt).toBe('a'.repeat(159));
  });
});

it.each([
  ['x'.repeat(4097),'EXPLAIN_INPUT_TOO_LONG'],
  ['echo '+'a '.repeat(129),'EXPLAIN_TOO_MANY_TOKENS'],
  [Array(26).fill('echo').join(';'),'EXPLAIN_TOO_MANY_STAGES'],
  ['('.repeat(10)+'echo'+')'.repeat(10),'EXPLAIN_TOO_DEEP'],
])('returns structured Convex limit codes: %s', async (cmd,code) => {
  await expect(explain(await explainFixture(),cmd)).rejects.toMatchObject({data:{code}});
});

it('keeps wrapper children adjacent without moving list terminators, and preserves unknown kinds',async()=>{
 const t=await explainFixture();
 const result=await explain(t,'sudo rm f; echo done');
 expect(result.stages.map((stage:{tokens:{value:string}[]})=>stage.tokens[0].value)).toEqual(['sudo','rm','echo']);
 expect(result.stages[1].tokens.some((token:{value:string})=>token.value===';')).toBe(false);
 for(const input of ['echo <<EOF\nrm f\nEOF','echo \\$(rm -rf /)']) {
   const result=await explain(t,input);
   expect(result.stages[0].tokens.at(-1).kind).toBe('unknown');
 }
});

it('resolves parent-page COMMANDS definitions to their real section anchors', async()=>{
 const t=await explainFixture(20);
 const result=await explain(t,'systemctl restart nginx');
 expect(result.stages[0].tokens[1]).toMatchObject({kind:'subcommand',value:'restart',page:{name:'systemctl',section:'1'},anchor:'unit-commands-introspection-and-modification'});
 expect(result.stages[0].tokens[1].excerpt).toContain('Stop and then start');
 const search=await t.query(api.queries.search,{distro:'debian',q:'systemctl restart',section:null,limit:20,offset:0});
 expect(search.results[0]).toMatchObject({name:'systemctl',symbolKind:'subcommand',anchorId:'unit-commands-introspection-and-modification'});
});


const factDescriptions = new Set([
 'rm deletes files.', 'find -delete deletes the files it matches.',
 'git clean deletes files from the working tree.', 'mkfs creates a new filesystem, erasing what the device held.',
 'truncate changes file sizes; a size of 0 empties a file.', '> replaces the contents of the file it writes to.',
]);
const hints = new Set([
 'Run it with `ls -d` in place of `rm` first to see what it would act on.',
 'Run it with `-print` in place of `-delete` first.', 'Run `git clean -n` first.', 'Add `-n` to see what it would do.',
]);
let reviewHarness: ReturnType<typeof explainFixture> | undefined;
const reviewed = () => reviewHarness ??= explainFixture(66,true);
describe('round-3 real-metadata review corpus',()=>{
 it.each(reviewFixture.cases)('$distro: $cmd (previous note: $hadNote)',async({distro,cmd})=>{
  const result=await explain(await reviewed(),cmd,distro);
  const notes=result.stages.flatMap((stage:{destructive:{description:string;dryRun:string|null}[]})=>stage.destructive);
  expect(notes.every((note:{description:string})=>factDescriptions.has(note.description))).toBe(true);
  expect(new Set(notes.map((note:{description:string})=>note.description)).size).toBe(notes.length);
  expect(notes.every((note:{dryRun:string|null})=>note.dryRun===null || hints.has(note.dryRun))).toBe(true);
  if(result.diagnostics.length || result.stages.some((stage:{tokens:{kind:string}[]})=>stage.tokens.some(t=>t.kind==='unknown'))) expect(notes.every((note:{dryRun:string|null})=>note.dryRun===null)).toBe(true);
 });
 it.each([
  ['rm file','rm deletes files.','ls -d'],
  ['find . -delete','find -delete deletes the files it matches.','-print'],
  ['git clean -f','git clean deletes files from the working tree.','git clean -n'],
  ['mkfs.ext4 /dev/sdb1','mkfs creates a new filesystem, erasing what the device held.','Add `-n`'],
  ['truncate -s 0 file','truncate changes file sizes; a size of 0 empties a file.',null],
  ['echo new > file','> replaces the contents of the file it writes to.',null],
  ['find . -exec rm {} \\;','rm deletes files.','ls -d'],
  ['find . -execdir rm {} \\;','rm deletes files.','ls -d'],
  ['find . -exec truncate -s 0 {} \\;','truncate changes file sizes; a size of 0 empties a file.',null],
  ['find . -exec mkfs.ext4 {} \\;','mkfs creates a new filesystem, erasing what the device held.','Add `-n`'],
  ['find . -exec find {} -delete \\;','find -delete deletes the files it matches.',null],
  ['xargs -I % git -C % clean -f','git clean deletes files from the working tree.',null],
  ['xargs rm','rm deletes files.','ls -d'],
  ['xargs -I % rm %','rm deletes files.','ls -d'],
 ])('emits an exact command fact and supported hint: %s',async(cmd,description,hint)=>{
  const result=await explain(await reviewed(),cmd);
  const note=result.stages.flatMap((stage:{destructive:{description:string;dryRun:string|null}[]})=>stage.destructive).find((note:{description:string})=>note.description===description);
  expect(note).toBeDefined();
  if(hint) expect(note.dryRun).toContain(hint); else expect(note.dryRun).toBeNull();
 });
 it.each(['sudo rm file','doas rm file','env rm file','nice rm file','timeout 5 rm file','nohup rm file','time rm file','command rm file','exec rm file'])('recognizes real wrapper command positions: %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.stages.flatMap((s:{destructive:{description:string}[]})=>s.destructive).some((n:{description:string})=>n.description==='rm deletes files.')).toBe(true);
 });
 it.each(['sudo -l rm -f file','sudo -v rm file','command -v rm','command -V rm','type rm','which rm','echo "rm -f file"','printf "rm file"','# rm file','"rm file"','rm --help','rm --version','./rm -f file','./sudo rm file'])('does not infer execution from text or non-executing modes: %s',async cmd=>{
  expect((await explain(await reviewed(),cmd)).stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it('deduplicates command facts and suppresses hints on unknown lines',async()=>{
  const result=await explain(await reviewed(),'rm a; rm b; missing');
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it.each(['truncate -s=0 f','git -C=foo clean -f','find . -exec rm -f x +','find . -exec rm {} {} +','find . -exec rm {} ;'])('marks invalid or unsupported syntax: %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it('keeps optional values, replacement templates and redirect globs honest',async()=>{
  const optional=await explain(await reviewed(),'rm --interactive never -rf build');
  expect(optional.stages[0].tokens.find((t:{value:string})=>t.value==='never').kind).toBe('argument');
  for(const cmd of ['find . -exec truncate -s 0 {} \\;','find . -exec rm {}.bak \\;','find . -exec rm ./{} \\;','xargs -I % git -C % clean -f','find . -exec truncate -s{} f \\;','xargs -I={} rm ={}']) {
   const result=await explain(await reviewed(),cmd);
   expect(result.stages.flatMap((s:{tokens:{kind:string}[]})=>s.tokens).some((t:{kind:string})=>t.kind==='expansion')).toBe(true);
  }
  for(const cmd of ['git -Cfoo clean -f','find . -exec git -C{} clean -f \\;']) {
    const result=await explain(await reviewed(),cmd);
    expect(result.stages.flatMap((stage:{tokens:{kind:string;value:string}[]})=>stage.tokens).some((t:{kind:string;value:string})=>t.kind==='subcommand' && t.value==='clean')).toBe(true);
  }
  const marker=await explain(await reviewed(),'xargs -I={} rm ={}');
  expect(marker.stages[1].tokens.at(-1)).toMatchObject({kind:'expansion',page:{name:'xargs'},anchor:`debian-${reviewFixture.pages.find(page=>page.name==='xargs')!.options.find(row=>row.flags.startsWith('-I'))!.anchorId}`,shell:null});
  expect(marker.stages[0].tokens.find((t:{kind:string})=>t.kind==='optionArgument').value).toBe('={}');
  const option=await explain(await reviewed(),'xargs -I f rm -f f');
  expect(option.stages.at(-1).tokens.find((t:{text:string})=>t.text==='-f').kind).toBe('unknown');
  const redirect=await explain(await reviewed(),'echo new > *.txt');
  expect(redirect.stages[0].tokens.at(-1).kind).toBe('glob');
  expect(redirect.stages[0].destructive).toEqual([]);
 });
});

it('accepts short equals only when documented and preserves legacy optional metadata',async()=>{
 const t=await explainFixture(66);
 await t.run(async ctx=>{
  const active=await ctx.db.query('activeReleases').withIndex('by_stage_and_locale_and_distro',q=>q.eq('stage','prod').eq('locale','en').eq('distro','debian')).unique();
  const size=await ctx.db.query('manPageOptionFlags').withIndex('by_releaseId_and_flag_and_nameNorm',q=>q.eq('releaseId',active!.releaseId).eq('flag','-s').eq('nameNorm','truncate')).first();
  const interactive=await ctx.db.query('manPageOptionFlags').withIndex('by_releaseId_and_flag_and_nameNorm',q=>q.eq('releaseId',active!.releaseId).eq('flag','--interactive').eq('nameNorm','rm')).first();
  await ctx.db.patch(size!._id,{flags:'-s=SIZE'});
  await ctx.db.patch(interactive!._id,{flags:'--interactive',argumentOptional:undefined});
 });
 const documented=await explain(t,'truncate -s=0 file');
 expect(documented.diagnostics).toEqual([]);
 expect(documented.stages[0].tokens[2]).toMatchObject({kind:'optionArgument',value:'0'});
 const optional=await explain(t,'rm --interactive never -f file');
 expect(optional.stages[0].tokens.find((t:{value:string})=>t.value==='never').kind).toBe('argument');
});

it.each(['find . -mtime 7d -delete','find . -type q -delete','xargs -n nonsense rm file','xargs -I "" rm file','rm $UNKNOWN'])('does not offer a preview for an unmodeled or runtime form: %s',async cmd=>{
 const result=await explain(await reviewed(),cmd);
 expect(result.stages.flatMap((s:{destructive:{dryRun:string|null}[]})=>s.destructive).every((n:{dryRun:string|null})=>n.dryRun===null)).toBe(true);
});

describe('round 4: whole-line admission and response bounds',()=>{
 it.each(UNSUPPORTED_FORMS)('emits neither facts nor hints for unsupported %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it.each(reviewR4.cases)('review replay $group: $cmd',async({cmd})=>{
  const result=await explain(await reviewed(),cmd);
  const notes=result.stages.flatMap((s:{destructive:{description:string;dryRun:string|null}[]})=>s.destructive);
  expect(notes.every((n:{description:string;dryRun:string|null})=>factDescriptions.has(n.description) && (n.dryRun===null || hints.has(n.dryRun)))).toBe(true);
  if(result.diagnostics.length || result.stages.some((s:{tokens:{kind:string}[]})=>s.tokens.some(t=>t.kind==='unknown'))) expect(notes).toEqual([]);
  expect(explanationBytes(result)).toBeLessThanOrEqual(EXPLAIN_OUTPUT_LIMITS.bytes);
  expect(result.stages.reduce((n:number,s:{tokens:unknown[]})=>n+s.tokens.length,0)).toBeLessThanOrEqual(EXPLAIN_OUTPUT_LIMITS.decodedTokens);
 });
 it.each(['rm -'+'r'.repeat(4090)+' x',"rm '"+'\u0001'.repeat(4090)+"'"])('bounds pathological decoded output',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(explanationBytes(result)).toBeLessThanOrEqual(65536);
  expect(result.diagnostics.join(' ').toLowerCase()).toContain('truncated');
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
  for(const stage of result.stages) for(const token of stage.tokens) if(token.kind==='option' && token.value==='-r') expect(token.text.length).toBeLessThanOrEqual(2);
 });
 it('drops an invocation that fails find validation even after an earlier valid command',async()=>{
  const result=await explain(await reviewed(),'rm a; find . -delete extra');
  expect(result.diagnostics.join(' ')).toContain('paths must precede expression');
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it.each(['xargs -I m rm m','xargs --max-lines rm item'])('keeps the actual rm executable for %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics).toEqual([]);
  expect(result.stages.flatMap((s:{destructive:{description:string}[]})=>s.destructive).some((n:{description:string})=>n.description==='rm deletes files.')).toBe(true);
 });
 it('keeps shell redirects on the wrapper invocation',async()=>{
  const result=await explain(await reviewed(),'env echo text > out');
  expect(result.diagnostics).toEqual([]);
  expect(result.stages[0].tokens.some((t:{kind:string})=>t.kind==='redirect')).toBe(true);
  expect(result.stages[1].tokens.some((t:{kind:string})=>t.kind==='redirect')).toBe(false);
  expect(result.stages.flatMap((s:{destructive:{description:string}[]})=>s.destructive)).toEqual([{description:'> replaces the contents of the file it writes to.',dryRun:null}]);
 });
 it('does not reinterpret an unquoted CR command as rm',async()=>{
  const result=await explain(await reviewed(),'rm\r item');
  expect(result.diagnostics.join(' ')).toContain('control character');
  expect(result.stages[0].tokens[0].kind).toBe('unknown');
 });
});

describe('round 5: grammar and wrapper admission',()=>{
 it.each(reviewR5)('round-5 review $group: $cmd',async({cmd,errorCode})=>{
  if(errorCode) {await expect(explain(await reviewed(),cmd)).rejects.toThrow(errorCode);return;}
  const result=await explain(await reviewed(),cmd);
  const notes=result.stages.flatMap((s:{destructive:{description:string;dryRun:string|null}[]})=>s.destructive);
  expect(notes.every((n:{description:string;dryRun:string|null})=>factDescriptions.has(n.description) && (n.dryRun===null || hints.has(n.dryRun)))).toBe(true);
  if(result.diagnostics.length || result.stages.some((s:{tokens:{kind:string}[]})=>s.tokens.some(t=>t.kind==='unknown'))) expect(notes).toEqual([]);
  expect(explanationBytes(result)).toBeLessThanOrEqual(65536);
 });
 it.each(['|','&&','||'])('rejects comment-only boundary after %s',async op=>{
  const result=await explain(await reviewed(),`rm x ${op} # hi`);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it.each(["rm x{,''}",'rm x{,""}','timeout invalid rm x','nice -n invalid rm x'])('suppresses facts and hints for %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it.each(['env >out rm x','sudo -u root >out rm x','timeout >out 5 rm x','nice -n >out 1 rm x','env -u >out HOME rm x'])('resolves interleaved redirects for %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics).toEqual([]);
  expect(result.stages[1].tokens[0]).toMatchObject({kind:'command',value:'rm'});
  expect(result.stages.flatMap((s:{destructive:{description:string}[]})=>s.destructive).map((n:{description:string})=>n.description)).toEqual(['> replaces the contents of the file it writes to.','rm deletes files.']);
 });
});


describe('round 6 wrapper argv admission',()=>{
 it.each(['\\377','\\xFF','\\n',','])('retains known GNU delimiter %s',async delimiter=>{
  const result=await explain(await reviewed(),`xargs -d '${delimiter}' rm x`);
  expect(result.diagnostics).toEqual([]);
  expect(result.stages.flatMap((s:{destructive:{description:string}[]})=>s.destructive).map((n:{description:string})=>n.description)).toContain('rm deletes files.');
 });
 it.each(reviewR6)('fresh review $group: $cmd',async({cmd,errorCode})=>{
  if(errorCode) {await expect(explain(await reviewed(),cmd)).rejects.toThrow(errorCode);return;}
  const result=await explain(await reviewed(),cmd);
  const notes=result.stages.flatMap((s:{destructive:{description:string;dryRun:string|null}[]})=>s.destructive);
  expect(notes.every((n:{description:string;dryRun:string|null})=>factDescriptions.has(n.description) && (n.dryRun===null || hints.has(n.dryRun)))).toBe(true);
  if(result.diagnostics.length || result.stages.some((s:{tokens:{kind:string}[]})=>s.tokens.some(t=>t.kind==='unknown'))) expect(notes).toEqual([]);
  expect(explanationBytes(result)).toBeLessThanOrEqual(65536);
  expect(result.stages.flatMap((s:{tokens:unknown[]})=>s.tokens).length).toBeLessThanOrEqual(256);
 });
 it.each(['timeout 1 VAR=value rm x','nice VAR=value rm x','nohup VAR=value rm x','command VAR=value rm x','exec VAR=value rm x','doas VAR=value rm x','/usr/bin/time VAR=value rm x','xargs VAR=value rm x','env VAR=value -- rm x','env VAR=value -u VAR rm x',"xargs -d '\\400' rm x","xargs -d '\\777' rm x"])('suppresses facts for %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics.length).toBeGreaterThan(0);
  expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
 });
 it.each(['VAR=value rm x','env VAR=value rm x','sudo VAR=value rm x'])('retains valid assignment resolution for %s',async cmd=>{
  const result=await explain(await reviewed(),cmd);
  expect(result.diagnostics).toEqual([]);
  expect(result.stages.flatMap((s:{destructive:{description:string}[]})=>s.destructive).map((n:{description:string})=>n.description)).toContain('rm deletes files.');
 });
});

it.each(['sudo -- VAR=1 rm x','sudo -u root -- VAR=1 rm x','env command rm x','env exec rm x','sudo nice command rm x','command env exec rm x'])('round 7: rejects false shell dispatch for %s',async cmd=>{
 const result=await explain(await reviewed(),cmd);
 expect(result.diagnostics.length).toBeGreaterThan(0);
 expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
});

it.each(['xargs -p rm x','xargs --interactive rm x','xargs xargs -r rm x','env -i doas -n rm x','exec -c doas -n rm x','>out time command rm x','time >out time exec rm x'])('differential admission regressions: %s',async cmd=>{
 const result=await explain(await explainFixture(),cmd);
 expect(result.diagnostics.length).toBeGreaterThan(0);
 expect(result.stages.flatMap((s:{destructive:unknown[]})=>s.destructive)).toEqual([]);
});

// C5: release-scoped task-phrase search, its backfill and sync, and the top-hit brief.
const NEW_SHA = 'a'.repeat(64);
const generated = {
  provider: 'fixture', model: 'fixture', promptVersion: 'b6-v1', generatedAt: '2026-10-28',
  summary: 'Creates and extracts archives.', examples: [], rejected: 0,
  taskPhrases: ['extract a tar.gz file', 'create a tar archive', 'list archive contents'],
};

async function withTarLayer() {
  const t = await explainFixture();
  await t.run(async (ctx) => {
    await ctx.db.insert('manPageGenerated', {
      contentSha256: 'tar', updatedAt: '2026-10-28', generated,
      tldr: { commit: 'abc', path: 'common/tar.md', rejected: 0, flagUsage: [], examples: [{ description: 'Extract a gzipped archive', command: 'tar xzf source.tar.gz' }] },
    });
    for (const page of await ctx.db.query('manPages').withIndex('by_contentSha256', (q) => q.eq('contentSha256', 'tar')).take(4)) {
      await ctx.db.patch(page._id, { verifiedFlagUsage: [{ flag: '-f', count: 2, source: 'tldr' }, { flag: '-x', count: 3, source: 'tldr' }, { flag: '-Q', count: 9, source: 'tldr' }] });
    }
  });
  await t.mutation(internal.taskPhrases.syncHashes, { contentSha256s: ['tar'] });
  return t;
}

/** An inactive, newer release holding `count` pages with tar's content hash, and their task rows. */
async function crowd(t: Awaited<ReturnType<typeof explainFixture>>, count: number) {
  await t.run(async (ctx) => {
    const releaseId = await ctx.db.insert('datasetReleases', { distro: 'debian', datasetReleaseId: 'debian-next', locale: 'en', imageRef: 'fixture', imageDigest: 'fixture', ingestedAt: '2026-10-29', pageCount: count });
    for (let i = 0; i < count; i++) {
      const name = `tar${i}`;
      await ctx.db.insert('manPages', { name, section: '1', releaseId, datasetReleaseId: 'debian-next', externalId: name, locale: 'en', distro: 'debian', sitemapPage: 1, title: name, description: 'newer copy', sourcePath: name, contentSha256: 'tar', hasParseWarnings: false });
    }
  });
  await t.mutation(internal.taskPhrases.syncHashes, { contentSha256s: ['tar'] });
}

const search = (q: string, extra: { distro?: 'debian' | 'freebsd'; section?: string | null; brief?: boolean } = {}) =>
  ({ distro: extra.distro ?? 'debian', q, section: extra.section ?? null, limit: 20, offset: 0, ...(extra.brief ? { brief: true } : {}) });

describe('task-phrase search (C5)', () => {
  it('answers a worded question with the page whose task phrase matches, citing the phrase', async () => {
    const t = await withTarLayer();
    const result = await t.query(api.queries.search, search('how do I extract a tarball'));
    expect(result.results[0]).toMatchObject({ name: 'tar', section: '1', match: 'task', taskPhrase: 'extract a tar.gz file' });
    // Only the active release of the requested distro, even though the hash is shared.
    const bsd = await t.query(api.queries.search, search('how do I extract a tarball', { distro: 'freebsd' }));
    expect(bsd.results.filter((hit) => hit.name === 'tar')).toHaveLength(1);
    expect((await t.query(api.queries.search, search('extract archive', { section: '8' }))).results.filter((hit) => hit.match === 'task')).toEqual([]);
  });

  it('filters to the active release before its cap: 30 newer same-hash pages cannot hide it', async () => {
    const t = await withTarLayer();
    // More than eight newer pages share the hash, and more than 24 competing rows match the phrases.
    await crowd(t, 30);
    const rows = await t.run(async (ctx) => (await ctx.db.query('manPageTaskPhrases').take(100)).length);
    expect(rows).toBeGreaterThan(24);
    const result = await t.query(api.queries.search, search('how do I extract a tarball'));
    const tasks = result.results.filter((hit) => hit.match === 'task');
    expect(tasks.map((hit) => hit.name)).toEqual(['tar']);
  });

  it('never matches on stop words alone, and leaves one-word queries to names', async () => {
    const t = await withTarLayer();
    expect((await t.query(api.queries.search, search('how do I'))).results.filter((hit) => hit.match === 'task')).toEqual([]);
    expect((await t.query(api.queries.search, search('extract'))).results.filter((hit) => hit.match === 'task')).toEqual([]);
  });
});

describe('task-phrase rows (C5)', () => {
  it('follow generated records: written on upload, removed when an operator suppresses the part', async () => {
    vi.useFakeTimers();
    const t = await explainFixture();
    await t.run(async (ctx) => {
      for (const page of await ctx.db.query('manPages').withIndex('by_contentSha256', (q) => q.eq('contentSha256', 'cp')).take(4)) await ctx.db.patch(page._id, { contentSha256: NEW_SHA });
    });
    await t.mutation(internal.generated.upsertRecords, { records: [{ contentSha256: NEW_SHA, generated }], updatedAt: '2026-10-29' });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    const rows = () => t.run(async (ctx) => (await ctx.db.query('manPageTaskPhrases').take(10)).filter((row) => row.contentSha256 === NEW_SHA));
    expect((await rows()).map((row) => row.name)).toEqual(['cp', 'cp']);
    await t.mutation(internal.generated.suppressParts, { contentSha256: NEW_SHA, parts: ['generated'] });
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    expect(await rows()).toEqual([]);
    vi.useRealTimers();
  });

  it('upgrades pending version-2 backfills and marks verified flag candidates ready', async () => {
    vi.useFakeTimers();
    try {
      const t = await withTarLayer();
      await t.run(async ctx => {
        const pages = await ctx.db.query('manPages').withIndex('by_contentSha256', q => q.eq('contentSha256', 'tar')).take(4);
        for (const page of pages) {
          await ctx.db.patch(page._id, { popularityScore: 6123 });
          const jobId = await ctx.scheduler.runAfter(0, internal.taskPhrases.backfillRelease, { releaseId: page.releaseId });
          await ctx.db.insert('taskPhraseBackfills', { releaseId: page.releaseId, version: 2, cursor: null,
            scanned: 1, written: 1, jobId, attempts: 0, updatedAt: 0 });
        }
      });
      const oldJobs = await t.run(async ctx => (await ctx.db.query('taskPhraseBackfills').take(4)).map(row => row.jobId!));
      expect((await t.mutation(internal.taskPhrases.backfillActiveReleases, {})).scheduled).toBe(2);
      expect(await t.run(async ctx => Promise.all(oldJobs.map(async id => (await ctx.db.system.get(id))?.state.kind)))).toEqual(['canceled', 'canceled']);
      const current = await t.run(ctx => ctx.db.query('taskPhraseBackfills').take(4));
      for (const row of current) {
        expect(await t.mutation(internal.taskPhrases.backfillRelease, { releaseId: row.releaseId })).toEqual({ done: false });
        expect(await t.mutation(internal.taskPhrases.backfillRelease, { releaseId: row.releaseId, generation: row.generation! - 1 })).toEqual({ done: false });
      }
      await t.finishAllScheduledFunctions(() => vi.runAllTimers());
      const rows = await t.run(ctx => ctx.db.query('manPageTaskPhrases').take(4));
      expect(rows).toHaveLength(2);
      expect(rows.every(row => row.popularityScore === 6123)).toBe(true);
      const releases = await t.run(ctx => ctx.db.query('datasetReleases').take(4));
      expect(releases.every(release => release.flagSearchReady && release.flagSearchGeneration !== undefined)).toBe(true);
      const flags = await t.run(ctx => ctx.db.query('flagSearchCandidates').take(20));
      expect(flags.some(row => row.flag === '--extract' && row.candidates.some(c => c.name === 'tar'))).toBe(true);
      expect((await t.mutation(internal.taskPhrases.backfillActiveReleases, {})).scheduled).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('backfill every active release once, report durable per-release status, and are idempotent', async () => {
    vi.useFakeTimers();
    const t = await explainFixture();
    await t.run(async (ctx) => { await ctx.db.insert('manPageGenerated', { contentSha256: 'tar', updatedAt: 'x', generated }); });
    const before = await t.query(internal.taskPhrases.status, {});
    expect(before.complete).toBe(false);
    expect(before.releases.map((release) => release.state)).toEqual(['missing', 'missing']);
    expect(await t.mutation(internal.taskPhrases.backfillActiveReleases, {})).toEqual({ scheduled: 2, complete: 0, stopped: [] });
    expect((await t.query(internal.taskPhrases.status, {})).releases.map((release) => release.state)).toEqual(['running', 'running']);
    await t.finishAllScheduledFunctions(() => vi.runAllTimers());
    const after = await t.query(internal.taskPhrases.status, {});
    expect(after.complete).toBe(true);
    expect(after.releases.every((release) => release.state === 'complete' && release.scanned > 0 && release.written === 1)).toBe(true);
    // Running it again on the next deploy schedules nothing.
    expect(await t.mutation(internal.taskPhrases.backfillActiveReleases, {})).toEqual({ scheduled: 0, complete: 2, stopped: [] });
    expect((await t.query(api.queries.search, search('how do I extract a tarball'))).results[0]).toMatchObject({ name: 'tar', match: 'task' });
    vi.useRealTimers();
  });
});

describe('top-hit key flags (C5)', () => {
  it('counts spellings of one option together and shows its most used spelling once', async () => {
    const t = await withTarLayer();
    await t.run(async (ctx) => {
      const page = await ctx.db.query('manPages').withIndex('by_contentSha256', (q) => q.eq('contentSha256', 'tar')).first();
      await ctx.db.patch(page!._id, { verifiedFlagUsage: [{ flag: '-f', count: 4, source: 'tldr' }, { flag: '-x', count: 3, source: 'tldr' }, { flag: '--extract', count: 2, source: 'examples' }] });
    });
    const top = (await t.query(api.queries.search, search('tar', { brief: true }))).top!;
    expect(top.flags.map((flag) => [flag.flag, flag.anchorId])).toEqual([['-x', 'debian-extract'], ['-f', 'debian-file']]);
  });
});

describe('top-hit brief (C5)', () => {
  it('leads with the first sourced example, then verified key flags by use', async () => {
    const t = await withTarLayer();
    const result = await t.query(api.queries.search, search('tar', { brief: true }));
    expect(result.top).toMatchObject({
      name: 'tar', section: '1', package: null,
      example: { command: 'tar xzf source.tar.gz', description: 'Extract a gzipped archive', source: 'tldr', attribution: { name: 'tldr-pages', license: 'CC-BY-4.0' } },
      // -Q is counted but is not one of this manual's options, so it is not shown.
      flags: [{ flag: '-x', anchorId: 'debian-extract' }, { flag: '-f', anchorId: 'debian-file' }],
    });
    // Type-ahead and later pages pay nothing for it.
    expect('top' in (await t.query(api.queries.search, search('tar')))).toBe(false);
    expect((await t.query(api.queries.search, { ...search('tar', { brief: true }), offset: 1 })).top).toBeNull();
    // A page without examples or usage has no brief.
    expect((await t.query(api.queries.search, search('rsync', { brief: true }))).top).toBeNull();
  });
});
