// A write that stops between the file and the index is finished at the next
// start, and a write the indexer would refuse never reaches the file.
//
// Each case replays the journal and file state such a stop leaves behind.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { MaadEngine } from '../../src/engine.js';
import { OperationJournal, type JournalEntry } from '../../src/engine/journal.js';
import { docId, docType } from '../../src/types.js';
import { SqliteBackend } from '../../src/backend/sqlite/index.js';

const ROOT = path.resolve(__dirname, '../fixtures/_temp-interrupted-writes');
const NOTES = path.join(ROOT, 'notes');
const NOTE = path.join(NOTES, 'note-a.md');
const rm = () => rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const text = (id: string, title: string, body = 'body') =>
  `---\ndoc_id: ${id}\ndoc_type: note\nschema: note.v1\ntitle: ${title}\n---\n\n${body}\n`;

let engine: MaadEngine;

async function start(): Promise<void> {
  engine = new MaadEngine();
  expect((await engine.init(ROOT)).ok).toBe(true);
}

/** Stops the engine, then leaves one unfinished write in the journal. */
async function interrupt(op: JournalEntry['op'], id: string, file: string, act: () => void, status: JournalEntry['status'] = 'pending', files?: string[]): Promise<void> {
  await engine.close();
  const journal = new OperationJournal(path.join(ROOT, '_backend'));
  const entry = journal.begin(op, id, file);
  if (files) journal.setFiles(entry, files);
  act();
  if (status !== 'pending') journal.advance(entry, status);
}

const openEntries = () => new OperationJournal(path.join(ROOT, '_backend')).getPending().length;

async function titles(): Promise<string[]> {
  const found = await engine.findDocuments({ docType: docType('note'), fields: ['title'] });
  if (!found.ok) throw new Error('query failed');
  return found.value.results.map(r => String(r.fields?.['title'])).sort();
}

beforeEach(async () => {
  rm();
  for (const dir of ['_registry', '_schema', 'notes']) mkdirSync(path.join(ROOT, dir), { recursive: true });
  writeFileSync(path.join(ROOT, '_registry', 'object_types.yaml'),
    'types:\n  note:\n    path: notes/\n    id_prefix: note\n    schema: note.v1\n');
  writeFileSync(path.join(ROOT, '_schema', 'note.v1.yaml'),
    'type: note\nversion: 1\nrequired:\n  - doc_id\n  - title\nfields:\n  title:\n    type: string\n    index: true\n');
  writeFileSync(NOTE, text('note-a', 'Old'));
  await start();
  expect((await engine.indexAll({ force: true })).indexed).toBe(1);
});

afterEach(async () => {
  delete process.env['MAAD_MAX_DOC_BYTES'];
  await engine.close();
  rm();
});

describe('interrupted writes are finished at startup', () => {
  for (const status of ['pending', 'file_written'] as const) {
    it(`indexes an update stopped at ${status}`, async () => {
      await interrupt('update', 'note-a', NOTE, () => writeFileSync(NOTE, text('note-a', 'New')), status);
      await start();
      expect(await titles()).toEqual(['New']);
      expect(engine.health().recoveryActions).toContainEqual(expect.stringMatching(/^Interrupted write repaired: .*note-a/));
      await engine.close();
      expect(openEntries()).toBe(0);
      await start();
      expect(engine.health().recoveryActions).toEqual([]);
    });
  }

  it('indexes a create, so the id is not stuck', async () => {
    const file = path.join(NOTES, 'note-b.md');
    await interrupt('create', 'note-b', file, () => writeFileSync(file, text('note-b', 'Second')));
    await start();
    expect(await titles()).toEqual(['Old', 'Second']);
    expect((await engine.updateDocument(docId('note-b'), { title: 'Edited' })).ok).toBe(true);
  });

  it('finishes a soft delete', async () => {
    const moved = path.join(NOTES, '_deleted_note-a.md');
    await interrupt('delete', 'note-a', NOTE, () => renameSync(NOTE, moved), 'pending', [NOTE, moved]);
    await start();
    expect(await titles()).toEqual([]);
    expect(existsSync(moved)).toBe(true);
    const purge = await engine.createDocument(docType('note'), { title: 'x' }, 'x', 'note-a');
    expect(purge.ok).toBe(false); // still known as a soft-deleted record
  });

  it('finishes a hard delete', async () => {
    await interrupt('delete', 'note-a', NOTE, () => unlinkSync(NOTE), 'pending', [NOTE]);
    await start();
    expect(await titles()).toEqual([]);
  });

  it('drops a write that never reached the file', async () => {
    const missing = path.join(NOTES, 'note-z.md');
    await interrupt('create', 'note-z', missing, () => undefined);
    await interruptAgain('update', NOTE);
    await interruptAgain('delete', NOTE);
    await start();
    expect(await titles()).toEqual(['Old']);
    expect(engine.health().recoveryActions).toEqual([]);
    await engine.close();
    expect(openEntries()).toBe(0);
  });

  it('keeps a write it cannot finish, says so on every start, and finishes it once fixed', async () => {
    await interrupt('update', 'note-a', NOTE, () => writeFileSync(NOTE, 'not a record'), 'file_written');
    for (let i = 0; i < 2; i++) {
      await start();
      expect(engine.health().recoveryActions).toContainEqual(expect.stringMatching(/not repaired: .*Run reindex/));
      expect(await titles()).toEqual(['Old']);
      await engine.close();
    }
    writeFileSync(NOTE, text('note-a', 'Fixed'));
    await start();
    expect(await titles()).toEqual(['Fixed']);
  });

  it('does not read a journaled file outside the project', async () => {
    const outside = path.join(ROOT, '..', '_temp-outside.md');
    await interrupt('create', 'note-x', outside, () => undefined, 'file_written');
    await start();
    expect(await titles()).toEqual(['Old']);
    expect(engine.health().recoveryActions).toContainEqual(expect.stringContaining('outside the project'));
    await engine.close();
    await start();
    expect(engine.health().recoveryActions).toEqual([]);
  });

  it('still refuses to serve an index that was lost', async () => {
    writeFileSync(path.join(NOTES, 'note-b.md'), text('note-b', 'Second'));
    await interrupt('update', 'note-a', NOTE, () => writeFileSync(NOTE, text('note-a', 'New')), 'file_written');
    for (const file of ['maad.db', 'maad.db-wal', 'maad.db-shm']) rmSync(path.join(ROOT, '_backend', file), { force: true });
    engine = new MaadEngine();
    const result = await engine.init(ROOT, { guardEmptyIndex: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]!.code).toBe('INDEX_EMPTY');
    // A rebuild clears it, and the entry with it.
    await start();
    expect((await engine.indexAll()).indexed).toBe(2);
    await engine.close();
    await start();
    expect(await titles()).toEqual(['New', 'Second']);
    await engine.close();
    expect(openEntries()).toBe(0);
  });

  it('returns an error when the journal cannot be updated', async () => {
    await interrupt('update', 'note-a', NOTE, () => writeFileSync(NOTE, text('note-a', 'New')), 'file_written');
    const advance = vi.spyOn(OperationJournal.prototype, 'advance').mockImplementation(() => { throw new Error('disk full'); });
    engine = new MaadEngine();
    const result = await engine.init(ROOT);
    advance.mockRestore();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]!.message).toContain('disk full');
  });

  it('commits the repaired file where writes commit to git', async () => {
    await engine.close();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf-8' });
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'core.autocrlf', 'false');
    writeFileSync(path.join(ROOT, '.gitignore'), '_backend/\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    await start();
    await interrupt('update', 'note-a', NOTE, () => writeFileSync(NOTE, text('note-a', 'New')), 'file_written');
    await start();
    expect(await titles()).toEqual(['New']);
    expect(git('status', '--porcelain')).toBe('');
    expect(git('show', 'HEAD:notes/note-a.md')).toContain('title: New');
  });

  async function interruptAgain(op: JournalEntry['op'], file: string): Promise<void> {
    const journal = new OperationJournal(path.join(ROOT, '_backend'));
    const entry = journal.begin(op, 'note-a', file);
    if (op === 'delete') journal.setFiles(entry, [file, path.join(NOTES, '_deleted_note-a.md')]);
  }
});

describe('a record over the size cap is refused before it is written', () => {
  const big = 'y'.repeat(5000);
  beforeEach(() => { process.env['MAAD_MAX_DOC_BYTES'] = '1000'; });

  for (const [name, args] of [['replaced', [big, undefined]], ['appended', [undefined, big]]] as const) {
    it(`leaves the file alone when the body is ${name}`, async () => {
      const before = readFileSync(NOTE, 'utf-8');
      const result = await engine.updateDocument(docId('note-a'), { title: 'New' }, args[0], args[1]);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.errors[0]!.code).toBe('DOC_TOO_LARGE');
      expect(result.errors[0]!.details).toMatchObject({ fileWritten: false, capBytes: 1000 });
      expect(readFileSync(NOTE, 'utf-8')).toBe(before);
      expect(await titles()).toEqual(['Old']);
      expect(openEntries()).toBe(0);
      expect((await engine.updateDocument(docId('note-a'), { title: 'Fits' })).ok).toBe(true);
    });
  }

  it('creates nothing', async () => {
    const one = await engine.createDocument(docType('note'), { title: 'Big' }, big, 'note-big');
    expect(one.ok).toBe(false);
    if (!one.ok) expect(one.errors[0]!.code).toBe('DOC_TOO_LARGE');
    const bulk = await engine.bulkCreate([
      { docType: 'note', docId: 'note-big', fields: { title: 'Big' }, body: big },
      { docType: 'note', docId: 'note-ok', fields: { title: 'Ok' }, body: 'ok' },
    ]);
    if (!bulk.ok) throw new Error('bulk failed');
    expect(bulk.value.failed.map(f => f.error)).toEqual([expect.stringContaining('DOC_TOO_LARGE')]);
    expect(bulk.value.succeeded.map(s => s.docId)).toEqual(['note-ok']);
    expect(readdirSync(NOTES).sort()).toEqual(['note-a.md', 'note-ok.md']);
  });

  it('is off when the cap is 0', async () => {
    process.env['MAAD_MAX_DOC_BYTES'] = '0';
    expect((await engine.updateDocument(docId('note-a'), undefined, big)).ok).toBe(true);
  });
});

describe('bulk create', () => {
  const notes = (n: number, from = 0) => Array.from({ length: n }, (_, k) =>
    ({ docType: 'note', docId: `note-n${from + k}`, fields: { title: `T${from + k}` } }));

  it('returns results in input order', async () => {
    const result = await engine.bulkCreate([...notes(40), { docType: 'note', docId: 'note-a', fields: { title: 'Taken' } }]);
    if (!result.ok) throw new Error('bulk failed');
    expect(result.value.succeeded.map(s => s.index)).toEqual([...Array(40).keys()]);
    expect(result.value.failed).toMatchObject([{ index: 40, docId: 'note-a' }]);
    expect((await titles()).length).toBe(41);
    await engine.close();
    expect(openEntries()).toBe(0);
  });

  it.runIf(process.platform === 'win32' || process.platform === 'darwin')('refuses two ids that name one file', async () => {
    const result = await engine.bulkCreate([
      { docType: 'note', docId: 'note-Case', fields: { title: 'One' } },
      { docType: 'note', docId: 'note-case', fields: { title: 'Two' } },
    ]);
    if (!result.ok) throw new Error('bulk failed');
    expect(result.value.succeeded).toMatchObject([{ docId: 'note-Case' }]);
    expect(result.value.failed[0]!.error).toContain('already exists earlier in this batch');
  });

  it('indexes at the next start when the index cannot commit', async () => {
    const commit = vi.spyOn(SqliteBackend.prototype, 'commitBatch').mockImplementationOnce(function (this: SqliteBackend) {
      // Roll back what the batch indexed, as a failed COMMIT does.
      (this as unknown as { db: { exec(sql: string): void } }).db.exec('ROLLBACK');
      throw new Error('disk I/O error');
    });
    const result = await engine.bulkCreate(notes(3));
    commit.mockRestore();
    if (!result.ok) throw new Error('bulk failed');
    expect(result.value.succeeded).toEqual([]);
    expect(result.value.failed.map(f => f.error)).toEqual(Array(3).fill(expect.stringContaining('indexed on the next start')));
    await engine.close();
    await start();
    expect(await titles()).toEqual(['Old', 'T0', 'T1', 'T2']);
    await engine.close();
    expect(openEntries()).toBe(0);
  });

  it('removes the temporary copy a stopped create leaves', async () => {
    const file = path.join(NOTES, 'note-b.md');
    const temp = `${file}.maad-tmp-1-abc`;
    const other = path.join(NOTES, 'note-c.md.maad-tmp-1-abc');
    await interrupt('create', 'note-b', file, () => { writeFileSync(temp, text('note-b', 'Half')); writeFileSync(other, 'not ours'); });
    await start();
    expect(existsSync(temp)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(await titles()).toEqual(['Old']);
  });

  it('keeps every whole entry of a cut-off journal append', async () => {
    await engine.close();
    const journal = new OperationJournal(path.join(ROOT, '_backend'));
    journal.beginMany(['note-x', 'note-y'].map(id => ({ op: 'create' as const, docId: id, filePath: path.join(NOTES, `${id}.md`) })));
    const log = path.join(ROOT, '_backend', 'journal.log');
    const text = readFileSync(log, 'utf-8');
    writeFileSync(log, text.slice(0, text.length - 20));
    expect(new OperationJournal(path.join(ROOT, '_backend')).getPending().map(e => e.docId)).toEqual(['note-x']);
  });
});
