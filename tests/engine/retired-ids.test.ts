// A deleted record's doc_id is never issued again: not after a soft delete,
// a hard delete or a purge, and not after the index is rebuilt from files.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { appendFileSync, cpSync, existsSync, readFileSync, rmSync, unlinkSync } from 'node:fs';
import { MaadEngine } from '../../src/engine.js';
import { docType, type DocId } from '../../src/types.js';
import { RETIRED_IDS_FILE } from '../../src/engine/retired-ids.js';
import { simpleGit } from 'simple-git';

const FIXTURE_SRC = path.resolve(__dirname, '../fixtures/simple-crm');
const TEMP_ROOT = path.resolve(__dirname, '../fixtures/_temp-retired-ids');
const LIST = path.join(TEMP_ROOT, RETIRED_IDS_FILE);
const rm = (p: string) => rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

let engine: MaadEngine;

async function open(): Promise<MaadEngine> {
  const e = new MaadEngine();
  expect((await e.init(TEMP_ROOT)).ok).toBe(true);
  await e.indexAll();
  return e;
}

/** Drops the derived index and builds it again from the files. */
async function rebuild(): Promise<void> {
  await engine.close();
  rm(path.join(TEMP_ROOT, '_backend'));
  engine = await open();
}

async function reopen(): Promise<void> {
  await engine.close();
  engine = await open();
}

async function createClient(name: string): Promise<DocId> {
  const created = await engine.createDocument(docType('client'), { name, status: 'active' }, 'x');
  if (!created.ok) throw new Error(created.errors.map(e => e.message).join('; '));
  return created.value.docId;
}

function clientNameOfCase(title: string): unknown {
  const result = engine.join({ docType: docType('case'), refs: ['client'], fields: ['title'], refFields: { client: ['name'] } });
  if (!result.ok) throw new Error('join failed');
  return result.value.results.find(r => r.fields['title'] === title)?.refs['client']?.fields['name'];
}

beforeEach(async () => {
  rm(TEMP_ROOT);
  cpSync(FIXTURE_SRC, TEMP_ROOT, { recursive: true, filter: src => path.basename(src) !== '_backend' });
  engine = await open();
});

afterEach(async () => {
  await engine.close();
  rm(TEMP_ROOT);
});

describe('retired doc IDs', () => {
  it('keeps a soft-deleted name-based ID after a rebuild', async () => {
    const id = await createClient('Gone Co');
    expect((await engine.createDocument(docType('case'), { title: 'Old case', client: id, status: 'open' }, 'x')).ok).toBe(true);
    expect((await engine.deleteDocument(id, 'soft')).ok).toBe(true);

    await rebuild();
    const again = await engine.createDocument(docType('client'), { name: 'Gone Co', status: 'active' }, 'x');
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.errors[0]!.code).toBe('DUPLICATE_DOC_ID');
      expect(again.errors[0]!.message).toContain('retired');
      expect(again.errors[0]!.details).toMatchObject({ reason: 'retired' });
    }
    expect(clientNameOfCase('Old case')).toBeUndefined();
  });

  it('keeps a purged ID', async () => {
    const id = await createClient('Purged Co');
    expect((await engine.createDocument(docType('case'), { title: 'Purged case', client: id, status: 'open' }, 'x')).ok).toBe(true);
    expect((await engine.deleteDocument(id, 'soft')).ok).toBe(true);
    const purged = await engine.purgeSoftDeleted(new Date(Date.now() + 60_000).toISOString(), 100);
    expect(purged.ok && purged.value.purged.map(p => p.docId)).toContain(id);

    expect((await engine.createDocument(docType('client'), { name: 'Purged Co', status: 'active' }, 'x')).ok).toBe(false);
    await rebuild();
    expect((await engine.createDocument(docType('client'), { name: 'Purged Co', status: 'active' }, 'x')).ok).toBe(false);
    expect(clientNameOfCase('Purged case')).toBeUndefined();
  });

  it('keeps a hard-deleted ID, also in bulk create', async () => {
    const id = await createClient('Hard Co');
    expect((await engine.deleteDocument(id, 'hard')).ok).toBe(true);

    const single = await engine.createDocument(docType('client'), { name: 'Hard Co', status: 'active' }, 'x');
    expect(single.ok).toBe(false);
    const bulk = await engine.bulkCreate([{ docType: 'client', fields: { name: 'Hard Co', status: 'active' } }]);
    expect(bulk.ok && bulk.value.failed[0]?.error).toMatch(/^DUPLICATE_DOC_ID: .*retired/);
  });

  it('does not reissue a deleted top sequence number', async () => {
    // Notes have no name or title, so they get sequence IDs.
    const note = async () => {
      const created = await engine.createDocument(docType('case_note'), { case: 'cas-2026-001', author: 'x', noted_at: '2026-12-01' }, 'x');
      if (!created.ok) throw new Error(created.errors.map(e => e.message).join('; '));
      return created.value.docId as string;
    };
    const top = await note();
    expect(top).toMatch(/-\d{4}-\d{3}$/);
    expect((await engine.deleteDocument(top as DocId, 'hard')).ok).toBe(true);

    await rebuild();
    const next = await note();
    const seq = (id: string) => parseInt(id.slice(id.lastIndexOf('-') + 1), 10);
    expect(seq(next)).toBe(seq(top) + 1);
  });

  it('adds tombstones from before the list existed at startup', async () => {
    const id = await createClient('Early Co');
    expect((await engine.deleteDocument(id, 'soft')).ok).toBe(true);
    await engine.close();
    unlinkSync(LIST);

    engine = await open();
    expect(readFileSync(LIST, 'utf-8')).toContain(`"${id as string}"`);
    const purged = await engine.purgeSoftDeleted(new Date(Date.now() + 60_000).toISOString(), 100);
    expect(purged.ok).toBe(true);
    expect((await engine.createDocument(docType('client'), { name: 'Early Co', status: 'active' }, 'x')).ok).toBe(false);
  });

  it('reads soft-deleted files into the list when a rebuild finds them', async () => {
    const id = await createClient('Found Co');
    expect((await engine.deleteDocument(id, 'soft')).ok).toBe(true);
    await engine.close();
    unlinkSync(LIST);
    rm(path.join(TEMP_ROOT, '_backend'));

    engine = await open();
    expect(existsSync(LIST) && readFileSync(LIST, 'utf-8')).toContain(`"${id as string}"`);
    expect((await engine.createDocument(docType('client'), { name: 'Found Co', status: 'active' }, 'x')).ok).toBe(false);
  });

  it('retires a record whose file was removed by hand', async () => {
    const id = await createClient('Hand Co');
    unlinkSync(path.join(TEMP_ROOT, 'clients', `${id as string}.md`));
    await reopen();
    expect((await engine.createDocument(docType('client'), { name: 'Hand Co', status: 'active' }, 'x')).ok).toBe(false);
  });

  it('keeps the entry after a cut-off line', async () => {
    const a = await createClient('Cut A');
    expect((await engine.deleteDocument(a, 'hard')).ok).toBe(true);
    await engine.close();
    appendFileSync(LIST, '{"docId":"cli-half');

    engine = await open();
    const b = await createClient('Cut B');
    expect((await engine.deleteDocument(b, 'hard')).ok).toBe(true);
    await reopen();
    expect((await engine.createDocument(docType('client'), { name: 'Cut A', status: 'active' }, 'x')).ok).toBe(false);
    expect((await engine.createDocument(docType('client'), { name: 'Cut B', status: 'active' }, 'x')).ok).toBe(false);
  });

  it('still allows a new name', async () => {
    const id = await createClient('Reused Co');
    expect((await engine.deleteDocument(id, 'hard')).ok).toBe(true);
    const other = await engine.createDocument(docType('client'), { name: 'Reused Co', status: 'active' }, 'x', 'cli-reused-co-2');
    expect(other.ok).toBe(true);
  });
  it('commits the list with the delete in audit mode', async () => {
    await engine.close();
    const git = simpleGit(TEMP_ROOT);
    await git.init();
    await git.addConfig('user.email', 'noreply@example.invalid');
    await git.addConfig('user.name', 'Retired IDs Test');
    await git.add('.');
    await git.commit('fixture');
    engine = new MaadEngine();
    expect((await engine.init(TEMP_ROOT, {
      history: { effectiveMode: 'audit', configuredMode: 'audit', modeSource: 'project', options: {}, advisories: [] },
    })).ok).toBe(true);

    const id = await createClient('Audit Co');
    expect((await engine.deleteDocument(id, 'soft')).ok).toBe(true);
    const listPath = RETIRED_IDS_FILE.split(path.sep).join('/');
    expect((await git.raw(['ls-files', listPath])).trim()).toBe(listPath);
    expect((await git.status()).files.map(f => f.path)).not.toContain(listPath);
  });
});
