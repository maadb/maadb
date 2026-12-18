// ============================================================================
// Startup recovery — finish writes that stopped between the file and the index
//
// The journal names the file of every unfinished write. The file on disk is the
// truth, so each one is brought into the index before the engine serves reads.
// Repaired entries advance to `indexed`, which hands them to history recovery.
// ============================================================================

import { existsSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { docId, filePath as toFilePath } from '../types.js';
import type { EngineContext } from './context.js';
import type { JournalEntry } from './journal.js';
import { indexFile } from './indexing.js';
import { isWritePathContainedIn } from './pathguard.js';
import { markSoftDeleted } from './writes.js';

type Outcome =
  | { kind: 'repaired' }
  | { kind: 'nothing_to_do' }
  // Kept in the journal, so the next start tries again, unless it never could.
  | { kind: 'failed'; reason: string; final?: boolean };

export async function recoverInterruptedWrites(ctx: EngineContext): Promise<string[]> {
  const actions: string[] = [];
  const unindexed = ctx.journal.getUnindexed();
  removeTempFiles(ctx, unindexed);
  for (const entry of unindexed) {
    let outcome: Outcome;
    try {
      outcome = await recoverEntry(ctx, entry);
    } catch (error) {
      outcome = { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
    if (outcome.kind === 'failed') {
      actions.push(`Interrupted write not repaired: ${entry.filePath} (doc: ${entry.docId}): ${outcome.reason}. Run reindex to recover.`);
      if (outcome.final) ctx.journal.complete(entry.id);
    } else if (outcome.kind === 'nothing_to_do') {
      ctx.journal.complete(entry.id);
    } else {
      ctx.journal.advance(entry.id, 'indexed');
      actions.push(`Interrupted write repaired: ${entry.filePath} (doc: ${entry.docId}).`);
    }
  }
  return actions;
}

// A write stopped mid-publish can leave its temporary copy beside the target.
// Each is named after the target, so only the files of these entries match.
function removeTempFiles(ctx: EngineContext, entries: JournalEntry[]): void {
  const byDir = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (!isWritePathContainedIn(entry.filePath, ctx.projectRoot)) continue;
    const dir = path.dirname(entry.filePath);
    const names = byDir.get(dir) ?? new Set<string>();
    names.add(`${path.basename(entry.filePath)}.maad-tmp-`);
    byDir.set(dir, names);
  }
  for (const [dir, prefixes] of byDir) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const cut = name.indexOf('.maad-tmp-');
      if (cut < 0 || !prefixes.has(name.slice(0, cut + '.maad-tmp-'.length))) continue;
      try { rmSync(path.join(dir, name), { force: true }); } catch { /* the next start tries again */ }
    }
  }
}

async function recoverEntry(ctx: EngineContext, entry: JournalEntry): Promise<Outcome> {
  const files = entry.files ?? [entry.filePath];
  if (!files.every(file => isWritePathContainedIn(file, ctx.projectRoot))) {
    return { kind: 'failed', reason: 'the file is outside the project', final: true };
  }
  return entry.op === 'delete' ? recoverDelete(ctx, entry) : recoverFile(ctx, entry);
}

async function recoverFile(ctx: EngineContext, entry: JournalEntry): Promise<Outcome> {
  // The write never landed, or the record was deleted since.
  if (!existsSync(entry.filePath)) return { kind: 'nothing_to_do' };
  const id = docId(entry.docId);
  const before = ctx.backend.getDocument(id)?.fileHash;
  const indexed = await indexFile(ctx, toFilePath(entry.filePath));
  if (!indexed.ok) return { kind: 'failed', reason: indexed.errors.map(e => e.message).join('; ') };
  const unchanged = before !== undefined && before === ctx.backend.getDocument(id)?.fileHash;
  return unchanged && entry.status === 'pending' ? { kind: 'nothing_to_do' } : { kind: 'repaired' };
}

function recoverDelete(ctx: EngineContext, entry: JournalEntry): Outcome {
  // The file is moved or removed before the index changes, so a file still in
  // place means the delete never happened.
  if (existsSync(entry.filePath)) return { kind: 'nothing_to_do' };
  const id = docId(entry.docId);
  const doc = ctx.backend.getDocument(id);
  if (doc && path.resolve(ctx.projectRoot, doc.filePath as string) === path.resolve(entry.filePath)) {
    const deletedPath = entry.files?.find(file => file !== entry.filePath);
    if (deletedPath === undefined) {
      ctx.backend.removeDocument(id);
    } else if (existsSync(deletedPath)) {
      markSoftDeleted(ctx, doc, deletedPath);
    } else {
      return { kind: 'failed', reason: 'neither the file nor its deleted copy exists' };
    }
  }
  return { kind: 'repaired' };
}
