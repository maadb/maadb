// ============================================================================
// Retired document IDs (0.26.1)
//
// Once a record is deleted, its doc_id is never issued again: references that
// still name it must not start pointing at a new record. The index tombstone
// used to be the only reservation, so an index rebuild, a purge or a hard
// delete freed the ID.
//
// The list lives in the project, beside the registry, as one JSON object per
// line: `_registry/retired_ids.jsonl`. It is appended before the record's file
// is renamed or removed, and committed with the delete. It is canonical, so a
// rebuilt index restores it by reading the file, not the database.
//
// Write boundary (live-repo-as-MCP-host checklist): the only path is under the
// project root the engine was opened on, checked with the same containment
// test as record writes. No env var, cwd or install-folder default.
// ============================================================================

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isWritePathContainedIn } from './pathguard.js';
import { parseMatter } from '../parser/matter.js';

export const RETIRED_IDS_FILE = path.join('_registry', 'retired_ids.jsonl');

export type RetireReason = 'deleted' | 'purged' | 'file_removed' | 'doc_id_changed' | 'tombstone' | 'deleted_file';

export interface RetiredEntry {
  docId: string;
  docType: string;
  reason: RetireReason;
}

export class RetiredIds {
  readonly filePath: string;
  private readonly ids = new Set<string>();
  /** A torn last line (cut-off append) must not swallow the next entry. */
  private needsNewline = false;

  constructor(private readonly projectRoot: string) {
    this.filePath = path.join(projectRoot, RETIRED_IDS_FILE);
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    const raw = readFileSync(this.filePath, 'utf-8');
    this.needsNewline = raw.length > 0 && !raw.endsWith('\n');
    for (const line of raw.split('\n')) {
      const text = line.trim();
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as { docId?: unknown };
        if (typeof parsed.docId === 'string' && parsed.docId.length > 0) this.ids.add(parsed.docId);
      } catch {
        // A cut-off line from an interrupted append. Its delete never ran past
        // the append, so the record it names is still live or still indexed.
      }
    }
  }

  /**
   * The list's path for a delete commit, when it exists: entries added at
   * startup or by a rebuild ride along with the next delete.
   */
  commitPaths(): string[] {
    return existsSync(this.filePath) ? [this.filePath] : [];
  }

  get size(): number {
    return this.ids.size;
  }

  has(docId: string): boolean {
    return this.ids.has(docId);
  }

  /** Retired IDs starting with `prefix`, for sequence allocation. */
  withPrefix(prefix: string): string[] {
    const out: string[] = [];
    for (const id of this.ids) if (id.startsWith(prefix)) out.push(id);
    return out;
  }

  /**
   * Appends the entries not already retired. Returns true when the file
   * changed, so the caller can stage it with the delete commit. Throws when
   * the file cannot be written: the caller must not delete without it.
   */
  retire(entries: readonly RetiredEntry[]): boolean {
    const fresh: RetiredEntry[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
      if (this.ids.has(e.docId) || seen.has(e.docId)) continue;
      seen.add(e.docId);
      fresh.push(e);
    }
    if (fresh.length === 0) return false;
    if (!isWritePathContainedIn(this.filePath, this.projectRoot)) {
      throw new Error(`Retired ID list "${this.filePath}" escapes the project root`);
    }
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const retiredAt = new Date().toISOString();
    const lines = fresh
      .map(e => JSON.stringify({ docId: e.docId, docType: e.docType, retiredAt, reason: e.reason }))
      .join('\n');
    appendFileSync(this.filePath, `${this.needsNewline ? '\n' : ''}${lines}\n`, 'utf-8');
    this.needsNewline = false;
    for (const e of fresh) this.ids.add(e.docId);
    return true;
  }
}

/**
 * IDs of soft-deleted files found in a scan, for the retired list. A rebuilt
 * index has no tombstones, so these files are the only trace of the records.
 * The name gives the ID in the usual case; the frontmatter is read only when
 * that ID is not retired yet.
 */
export function deletedFileEntries(retired: RetiredIds, files: readonly string[], docType: string): RetiredEntry[] {
  const out: RetiredEntry[] = [];
  for (const file of files) {
    const fromName = path.basename(file, '.md').slice('_deleted_'.length);
    if (fromName && retired.has(fromName)) continue;
    let docId: unknown;
    try {
      docId = parseMatter(readFileSync(file, 'utf-8')).data['doc_id'];
    } catch {
      docId = undefined;
    }
    const id = typeof docId === 'string' && docId.length > 0 ? docId : fromName;
    if (id && !retired.has(id)) out.push({ docId: id, docType, reason: 'deleted_file' });
  }
  return out;
}
