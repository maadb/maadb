// Joins and ref-chain aggregates read fields through a ref. A soft-deleted
// target reads as no target, and a chain past its cap refuses.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import { rmSync, cpSync } from 'node:fs';
import type Database from 'better-sqlite3';
import { MaadEngine } from '../../src/engine.js';
import { docType, type DocId } from '../../src/types.js';
import { UNRESOLVED_GROUP_KEY } from '../../src/engine/reads.js';

const FIXTURE_SRC = path.resolve(__dirname, '../fixtures/simple-crm');
const TEMP_ROOT = path.resolve(__dirname, '../fixtures/_temp-ref-targets');
const rm = () => rmSync(TEMP_ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

let engine: MaadEngine;
let client: DocId;

beforeAll(async () => {
  rm();
  cpSync(FIXTURE_SRC, TEMP_ROOT, { recursive: true, filter: src => path.basename(src) !== '_backend' });
  engine = new MaadEngine();
  expect((await engine.init(TEMP_ROOT)).ok).toBe(true);
  await engine.indexAll({ force: true });

  const created = await engine.createDocument(docType('client'), { name: 'Gone Co', status: 'active' }, 'x');
  if (!created.ok) throw new Error('client not created');
  client = created.value.docId;
  expect((await engine.createDocument(docType('case'), { title: 'Kept', client, status: 'open' }, 'x')).ok).toBe(true);
  expect((await engine.deleteDocument(client, 'soft')).ok).toBe(true);
});

afterAll(async () => {
  await engine.close();
  rm();
});

describe('soft-deleted ref target', () => {
  it('leaves its fields out of a join, and keeps the live ones', () => {
    const result = engine.join({ docType: docType('case'), refs: ['client'], fields: ['title'], refFields: { client: ['name'] } });
    if (!result.ok) throw new Error('join failed');
    const row = result.value.results.find(r => r.fields['title'] === 'Kept')!;
    expect(row.refs['client']).toEqual({ docId: client, fields: {} });
    const names = result.value.results.flatMap(r => Object.values(r.refs['client']?.fields ?? {}));
    expect(names).toContain('Acme Corporation');
  });

  it('counts under the unresolved group in a ref chain', () => {
    const result = engine.aggregate({ docType: docType('case'), groupBy: 'client->name' });
    if (!result.ok) throw new Error('aggregate failed');
    expect(result.value.groups).toEqual(expect.arrayContaining([
      { value: 'Acme Corporation', count: 1 },
      { value: UNRESOLVED_GROUP_KEY, count: 1 },
    ]));
    expect(result.value.groups).toHaveLength(2);
  });
});

describe('ref chain past the first-hop cap', () => {
  // 1,000 busy cases for BUSY and 1,001 quiet ones for QUIET: 2,001 first-hop
  // values. Each QUIET case has one note, so a cut would drop QUIET's notes.
  beforeAll(() => {
    const { db } = (engine as unknown as { backend: { db: Database.Database } }).backend;
    const doc = db.prepare(`INSERT INTO documents (doc_id, doc_type, schema_ref, file_path, file_hash, indexed_at)
      VALUES (?, ?, 'x.v1', ?, 'h', '')`);
    const field = db.prepare(`INSERT INTO field_index (doc_id, field_name, field_value, field_type) VALUES (?, ?, ?, 'string')`);
    const add = (id: string, type: string, fields: Record<string, string>) => {
      doc.run(id, type, `${type}/${id}.md`);
      for (const [name, value] of Object.entries(fields)) field.run(id, name, value);
    };
    db.transaction(() => {
      add('cli-busy', 'client', { name: 'BUSY' });
      add('cli-quiet', 'client', { name: 'QUIET' });
      for (let i = 0; i < 2001; i++) {
        add(`cap-${i}`, 'case', { client: i < 1000 ? 'cli-busy' : 'cli-quiet' });
        for (let n = 0; n < (i < 1000 ? 2 : 1); n++) {
          add(`cap-note-${i}-${n}`, 'case_note', { case: `cap-${i}`, author: i === 2000 ? 'last' : 'cap' });
        }
      }
    })();
  });

  const chain = (filters?: Record<string, unknown>) =>
    engine.aggregate({ docType: docType('case_note'), groupBy: 'case->client->name', ...(filters ? { filters: filters as never } : {}) });

  it('refuses, and says how many values matched', () => {
    const result = chain({ author: { op: 'in', value: ['cap', 'last'] } });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]!.code).toBe('AGGREGATE_LIMIT_EXCEEDED');
    expect(result.errors[0]!.details).toMatchObject({ field: 'case', distinctValues: 2001, maxValues: 2000 });
  });

  it('is exact at the cap, once a filter narrows the query', () => {
    const result = chain({ author: { op: 'eq', value: 'cap' } });
    if (!result.ok) throw new Error('aggregate failed');
    expect(result.value.groups).toEqual([{ value: 'BUSY', count: 2000 }, { value: 'QUIET', count: 1000 }]);
    expect(result.value.total).toBe(3000);
    expect(result.value.truncated).toBe(false);
  });

  it('leaves a plain groupBy past the cap alone: its groups are exact and truncated says some are missing', () => {
    const result = engine.aggregate({ docType: docType('case_note'), groupBy: 'case', limit: 2000 });
    if (!result.ok) throw new Error('aggregate failed');
    expect(result.value.truncated).toBe(true);
    expect(result.value.groupsReturned).toBe(2000);
  });
});
