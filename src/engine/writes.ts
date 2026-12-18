// ============================================================================
// Writes — createDocument, updateDocument, deleteDocument
// ============================================================================

import { existsSync, mkdirSync } from 'node:fs';
import { readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

import { ok, err, singleErr, maadError, type Result } from '../errors.js';
import {
  docId as toDocId,
  filePath as toFilePath,
  type DocId,
  type DocType,
  type FilePath,
  type DocumentRecord,
} from '../types.js';
import { parseMatter } from '../parser/matter.js';
import { parseDocumentFromContent } from '../parser/index.js';
import { validateFrontmatter } from '../schema/index.js';
import { generateDocument, extractBody } from '../writer/index.js';
import type { EngineContext } from './context.js';
import { gitCommit } from './context.js';
import type { CreateResult, UpdateResult, DeleteResult, BulkCreateInput, BulkUpdateInput, BulkResult, BulkVerification, BulkDeleteResult, PurgeSoftDeletedResult, CommitFailureDetail } from './types.js';
import type { CommitOutcome } from '../git/index.js';
import type { ValidationWarning } from '../types.js';
import { checkDocSize, indexContent, indexFile } from './indexing.js';
import { generateDocId, readFrontmatter, toCanonicalRelPath } from './helpers.js';
import { atomicCreate, atomicWrite } from './journal.js';
import { checkDocIdSafe } from './docid-safe.js';
import { isWritePathContainedIn } from './pathguard.js';
import { validateCallerFields, validateStoredIdentity } from './write-boundary.js';

function isAlreadyExistsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST';
}

function retiredMessage(id: string): string {
  return `Document "${id}" was deleted earlier; its ID is retired and cannot be reused. Pass a different docId.`;
}

export function prepareCreateDocument(
  ctx: EngineContext,
  dt: DocType,
  fields: Record<string, unknown>,
  body?: string | undefined,
  customDocId?: string | undefined,
): Result<PreparedCreate> {
  const fieldsViolation = validateCallerFields(fields);
  if (fieldsViolation) {
    return singleErr(fieldsViolation.code, fieldsViolation.message);
  }
  const regType = ctx.registry.types.get(dt);
  if (!regType) return singleErr('UNKNOWN_TYPE', `Type "${dt as string}" not in registry`);

  const schema = ctx.schemaStore.getSchemaForType(dt);
  if (!schema) return singleErr('SCHEMA_NOT_FOUND', `No schema for type "${dt as string}"`);

  // Sequence allocation scans every indexed ID under the year prefix — other
  // doc_types sharing the prefix and soft-deleted tombstones included — so no
  // retired or foreign ID is reissued. Explicit IDs and usable name/title
  // slugs never consult it.
  const id = customDocId ?? generateDocId(regType.idPrefix, fields, seqPrefix => [
    ...ctx.backend.listDocIdsByPrefix(seqPrefix).map(existing => existing as string),
    ...ctx.retiredIds.withPrefix(seqPrefix),
  ]);

  // 0.7.6 — reject hostile docIds at the boundary. Only
  // customDocId can carry attacker-controlled content; auto-generated IDs are
  // path-safe by construction. Defense-in-depth assertContainedIn fires below
  // before the actual write, so a future bug here can't escape the project.
  const idRejection = checkDocIdSafe(id);
  if (idRejection) {
    return singleErr('INVALID_DOC_ID',
      `docId "${id}" rejected: ${idRejection.message}`,
      undefined,
      { reason: idRejection.reason },
    );
  }

  // Tombstones count: upserting over a soft-deleted row would orphan its
  // `_deleted_` file and drop the record before purge.
  const occupied = ctx.backend.getDocument(toDocId(id), { includeDeleted: true });
  if (occupied) {
    return singleErr('DUPLICATE_DOC_ID', occupied.deleted
      ? `Document "${id}" already exists as a soft-deleted record`
      : `Document "${id}" already exists`);
  }
  if (ctx.retiredIds.has(id)) return singleErr('DUPLICATE_DOC_ID', retiredMessage(id), undefined, { reason: 'retired' });

  const frontmatter: Record<string, unknown> = {
    ...fields,
    doc_id: id,
    doc_type: dt as string,
    schema: regType.schemaRef as string,
  };

  const validation = validateFrontmatter(frontmatter, schema, ctx.registry, undefined, { mode: 'write' });
  if (!validation.valid) {
    return err(validation.errors.map(e => maadError('VALIDATION_FAILED', `${e.field}: ${e.message}`)));
  }

  const markdown = generateDocument(frontmatter, schema, body);

  const dirPath = path.join(ctx.projectRoot, regType.path);
  if (!isWritePathContainedIn(dirPath, ctx.projectRoot)) {
    return singleErr('PATH_OUTSIDE_PROJECT', `Write directory "${dirPath}" escapes the project root`);
  }

  const fp = path.join(dirPath, `${id}.md`);

  // 0.7.6 — defense-in-depth: assert the resolved write path
  // is contained within the project root. checkDocIdSafe above should have
  // already rejected any traversal attempt; this catches future regressions
  // (e.g., a new code path that bypasses validation) before disk touches.
  if (!isWritePathContainedIn(fp, ctx.projectRoot)) {
    return singleErr('PATH_OUTSIDE_PROJECT',
      `resolved write path "${fp}" is outside project root "${ctx.projectRoot}"`);
  }

  if (existsSync(fp)) {
    return singleErr('DUPLICATE_DOC_ID', `Document "${id}" already exists on disk`);
  }
  // Pre-flight parse: catches frontmatter / profile errors before any disk write,
  // so invalid writes never leave orphan files on disk.
  const preflight = parseDocumentFromContent(markdown, toFilePath(fp), ctx.registry.subtypeMap);
  if (!preflight.ok) {
    return err(preflight.errors.map(e => ({
      ...e,
      details: { ...e.details, docId: id, filePath: fp, fileWritten: false },
    })));
  }

  const size = checkDocSize(fp, markdown);
  if (!size.ok) return size;

  return ok({ id, dt, fields, markdown, fp, dirPath, validation });
}

export interface PreparedCreate {
  id: string;
  dt: DocType;
  fields: Record<string, unknown>;
  markdown: string;
  fp: string;
  dirPath: string;
  validation: CreateResult['validation'];
}

export async function createDocument(
  ctx: EngineContext, dt: DocType, fields: Record<string, unknown>, body?: string, customDocId?: string,
): Promise<Result<CreateResult>> {
  const prepared = prepareCreateDocument(ctx, dt, fields, body, customDocId);
  return prepared.ok ? publishPreparedCreate(ctx, prepared.value) : prepared;
}

/** Called only after admission, with the exact bytes already validated. */
export async function publishPreparedCreate(ctx: EngineContext, prepared: PreparedCreate): Promise<Result<CreateResult>> {
  const { id, dt, fields, markdown, fp, dirPath, validation } = prepared;
  try {
    if (!existsSync(dirPath)) mkdirSync(dirPath, { recursive: true });
  } catch (error) {
    return singleErr('WRITE_ERROR', `Failed to create write directory: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isWritePathContainedIn(dirPath, ctx.projectRoot)) {
    return singleErr('PATH_OUTSIDE_PROJECT',
      `Write directory "${dirPath}" escapes the project root through a symbolic link`);
  }

  // Durable write: journal → atomic write → index → git → complete
  const journalId = ctx.journal.begin('create', id, fp);

  try {
    await atomicCreate(fp, markdown);
  } catch (error) {
    ctx.journal.complete(journalId);
    if (isAlreadyExistsError(error)) {
      return singleErr('DUPLICATE_DOC_ID', `Document "${id}" already exists on disk`);
    }
    return singleErr('WRITE_ERROR',
      `Failed to create document "${id}": ${error instanceof Error ? error.message : String(error)}`);
  }
  ctx.journal.advance(journalId, 'file_written');

  const indexResult = await indexFile(ctx, toFilePath(fp));
  if (!indexResult.ok) {
    ctx.journal.advance(journalId, 'file_written'); // stays at file_written
    return err(indexResult.errors.map(e => ({
      ...e,
      details: { ...e.details, docId: id, filePath: fp, fileWritten: true, indexed: false, recoveryHint: 'Run maad reindex to recover' },
    })));
  }
  ctx.journal.advance(journalId, 'indexed');

  const commitOutcome = await gitCommit(ctx, {
    action: 'create',
    docId: toDocId(id),
    docType: dt,
    detail: '',
    summary: String(fields['name'] ?? fields['title'] ?? id),
    files: [fp],
    changed: true,
  });

  const result: CreateResult = {
    docId: toDocId(id),
    filePath: toFilePath(toCanonicalRelPath(ctx.projectRoot, fp)),
    version: 1,
    validation,
    writeDurable: commitOutcome.status !== 'failed',
  };
  if (commitOutcome.status === 'failed') {
    result.commitFailure = { code: commitOutcome.code, message: commitOutcome.message, action: 'create' };
  }
  return ok(result);
}

// Whether git already holds this file as it is on disk, or writes do not
// commit to git at all (no repository, feed mode).
async function gitHasFile(ctx: EngineContext, absPath: string): Promise<boolean> {
  if (!ctx.gitLayer) return true;
  const mode = ctx.history?.config.effectiveMode;
  if (mode === 'feed' || mode === 'read') return true;
  return ctx.gitLayer.isPathClean(absPath);
}

export async function updateDocument(
  ctx: EngineContext,
  id: DocId,
  fields?: Record<string, unknown> | undefined,
  body?: string | undefined,
  appendBody?: string | undefined,
  expectedVersion?: number | undefined,
  skipGit?: boolean | undefined,
): Promise<Result<UpdateResult>> {
  const doc = ctx.backend.getDocument(id);
  if (!doc) return singleErr('FILE_NOT_FOUND', `Document "${id as string}" not found`);

  if (expectedVersion !== undefined && doc.version !== expectedVersion) {
    return singleErr('VERSION_CONFLICT',
      `Expected version ${expectedVersion} but document is at version ${doc.version}`,
      undefined,
      { expected: expectedVersion, actual: doc.version },
    );
  }

  const schema = ctx.schemaStore.getSchemaForType(doc.docType);
  if (!schema) return singleErr('SCHEMA_NOT_FOUND', `No schema for type "${doc.docType as string}"`);

  const absPath = path.join(ctx.projectRoot, doc.filePath as string);
  if (!isWritePathContainedIn(absPath, ctx.projectRoot)) {
    return singleErr('PATH_OUTSIDE_PROJECT', `Document path "${absPath}" escapes the project root`);
  }

  let raw: string;
  try {
    raw = await readFile(absPath, 'utf-8');
  } catch {
    return singleErr('FILE_READ_ERROR', `Cannot read file: ${absPath}`);
  }

  let currentFm: Record<string, unknown>;
  try {
    currentFm = parseMatter(raw).data as Record<string, unknown>;
  } catch (error) {
    return singleErr('PARSE_ERROR',
      `Cannot parse frontmatter for "${id as string}": ${error instanceof Error ? error.message : String(error)}`);
  }
  const identityViolation = validateStoredIdentity(currentFm, doc);
  if (identityViolation) {
    return singleErr(identityViolation.code, identityViolation.message);
  }
  const changedFields: string[] = [];
  const updatedFm = { ...currentFm };
  if (fields !== undefined) {
    const fieldsViolation = validateCallerFields(fields);
    if (fieldsViolation) {
      return singleErr(fieldsViolation.code, fieldsViolation.message);
    }
    for (const [key, value] of Object.entries(fields)) {
      if (updatedFm[key] !== value) {
        changedFields.push(key);
        updatedFm[key] = value;
      }
    }
  }

  // Safety: ensure core fields were not stripped or corrupted
  const coreFields = ['doc_id', 'doc_type', 'schema'];
  for (const cf of coreFields) {
    if (currentFm[cf] !== undefined && (updatedFm[cf] === undefined || updatedFm[cf] === '')) {
      return singleErr('FRONTMATTER_GUARD', `Update would remove core field "${cf}" — aborting to prevent data loss`);
    }
  }
  for (const req of schema.required) {
    if (currentFm[req] !== undefined && (updatedFm[req] === undefined || updatedFm[req] === '')) {
      return singleErr('FRONTMATTER_GUARD', `Update would remove required field "${req}" — aborting to prevent data loss`);
    }
  }

  const validation = validateFrontmatter(updatedFm, schema, ctx.registry, undefined, {
    mode: 'write',
    changedFields: new Set(changedFields),
  });
  if (!validation.valid) {
    return err(validation.errors.map(e => maadError('VALIDATION_FAILED', `${e.field}: ${e.message}`)));
  }

  let currentBody = extractBody(raw);

  if (body !== undefined) {
    currentBody = body;
  } else if (appendBody !== undefined) {
    currentBody = currentBody.trimEnd() + '\n\n' + appendBody;
  }

  const markdown = generateDocument(updatedFm, schema, currentBody.trim() || undefined);

  // Pre-flight parse: catches frontmatter / profile errors before any disk write,
  // so invalid updates never clobber the existing file.
  const preflight = parseDocumentFromContent(markdown, toFilePath(absPath), ctx.registry.subtypeMap);
  if (!preflight.ok) {
    return err(preflight.errors.map(e => ({
      ...e,
      details: { ...e.details, docId: id as string, filePath: absPath, fileWritten: false },
    })));
  }

  // No-op update: the new bytes equal the file, the index already holds them,
  // no earlier operation on the file is still waiting to commit, and, where
  // writes commit to git, the file matches git (a retry after a failed or
  // interrupted commit must still commit). Nothing to write, index or commit.
  if (markdown === raw && preflight.value.fileHash === doc.fileHash && !ctx.journal.hasOpenEntry(absPath)
    && await gitHasFile(ctx, absPath)) {
    return ok({
      docId: id,
      docType: doc.docType,
      version: doc.version,
      changedFields,
      validation,
      writeDurable: true,
    });
  }

  const size = checkDocSize(absPath, markdown);
  if (!size.ok) return size;

  // Durable write: journal → atomic write → index → git → complete
  const journalId = ctx.journal.begin('update', id as string, absPath);

  await atomicWrite(absPath, markdown);
  ctx.journal.advance(journalId, 'file_written');

  // The bytes just written are in hand, so the indexer parses them without
  // reading the file back.
  const indexResult = await indexFile(ctx, toFilePath(absPath), { raw: markdown });
  if (!indexResult.ok) {
    return err(indexResult.errors.map(e => ({
      ...e,
      details: { ...e.details, docId: id as string, filePath: absPath, fileWritten: true, indexed: false, recoveryHint: 'Run maad reindex to recover' },
    })));
  }
  ctx.journal.advance(journalId, 'indexed');

  let commitOutcome: CommitOutcome = { status: 'noop' };
  if (!skipGit) {
    const detail = changedFields.length > 0
      ? `fields:${changedFields.join(',')}`
      : (appendBody ? 'body:append' : 'body:replace');
    const summaryStr = changedFields.length > 0
      ? changedFields.map(f => `${f}: ${String(updatedFm[f] ?? '')}`).join(', ')
      : 'Body updated';
    commitOutcome = await gitCommit(ctx, {
      action: 'update',
      docId: id,
      docType: doc.docType,
      detail,
      summary: summaryStr,
      files: [absPath],
      changed: markdown !== raw,
    });
  }

  const newDoc = ctx.backend.getDocument(id);

  const result: UpdateResult = {
    docId: id,
    docType: doc.docType,
    version: newDoc?.version ?? doc.version + 1,
    changedFields,
    validation,
    // In skipGit mode the bulk wrapper owns the commit; report durable here
    // so the inner result reflects the per-record outcome — the bulk path
    // sets its own writeDurable based on its trailing commit.
    writeDurable: commitOutcome.status !== 'failed',
  };
  if (commitOutcome.status === 'failed') {
    result.commitFailure = { code: commitOutcome.code, message: commitOutcome.message, action: 'update' };
  }
  return ok(result);
}

/** Points a live row at its renamed file and marks it deleted. */
export function markSoftDeleted(ctx: EngineContext, doc: DocumentRecord, deletedPath: string): void {
  ctx.backend.putDocument({
    ...doc,
    filePath: toFilePath(toCanonicalRelPath(ctx.projectRoot, deletedPath)),
    deleted: true,
    indexedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  // 0.8.0 — soft delete only flips deleted=1; clear the per-block semantic
  // index too so the doc's blocks stop consuming the search candidate pool and
  // the worker stops embedding dead blocks. A later restore + reindex rebuilds
  // them. (Hard delete handles this via removeDocument.)
  ctx.backend.semantic()?.deleteDoc(doc.docId as string);
}

export async function deleteDocument(
  ctx: EngineContext,
  id: DocId,
  mode: 'soft' | 'hard',
  skipGit?: boolean | undefined,
): Promise<Result<DeleteResult>> {
  const doc = ctx.backend.getDocument(id);
  if (!doc) return singleErr('FILE_NOT_FOUND', `Document "${id as string}" not found`);

  const absPath = path.join(ctx.projectRoot, doc.filePath as string);
  if (!isWritePathContainedIn(absPath, ctx.projectRoot)) {
    return singleErr('PATH_OUTSIDE_PROJECT', `Document path "${absPath}" escapes the project root`);
  }

  let currentFm: Record<string, unknown>;
  try {
    currentFm = await readFrontmatter(ctx.projectRoot, doc);
  } catch (error) {
    return singleErr('FILE_READ_ERROR',
      `Cannot read frontmatter for "${id as string}": ${error instanceof Error ? error.message : String(error)}`);
  }
  const identityViolation = validateStoredIdentity(currentFm, doc);
  if (identityViolation) {
    return singleErr(identityViolation.code, identityViolation.message);
  }

  // Retire the ID before the file moves: a crash in between leaves the record
  // live with its ID reserved, never deleted with its ID free.
  try {
    ctx.retiredIds.retire([{ docId: id as string, docType: doc.docType as string, reason: 'deleted' }]);
  } catch (error) {
    return singleErr('DELETE_ERROR',
      `Cannot record the retired ID for "${id as string}": ${error instanceof Error ? error.message : String(error)}`);
  }
  const retiredFiles = ctx.retiredIds.commitPaths();

  const journalId = ctx.journal.begin('delete', id as string, absPath);
  ctx.journal.setFiles(journalId, mode === 'soft'
    ? [absPath, path.join(path.dirname(absPath), `_deleted_${path.basename(absPath)}`)]
    : [absPath]);

  if (mode === 'hard') {
    try {
      await unlink(absPath);
    } catch {
      ctx.journal.complete(journalId);
      return singleErr('DELETE_ERROR', `Failed to delete file: ${absPath}`);
    }
    ctx.backend.removeDocument(id);
  } else {
    const dir = path.dirname(absPath);
    const base = path.basename(absPath);
    const deletedPath = path.join(dir, `_deleted_${base}`);
    if (!isWritePathContainedIn(deletedPath, ctx.projectRoot)) {
      ctx.journal.complete(journalId);
      return singleErr('PATH_OUTSIDE_PROJECT', `Deleted-document path "${deletedPath}" escapes the project root`);
    }

    try {
      await rename(absPath, deletedPath);
    } catch {
      ctx.journal.complete(journalId);
      return singleErr('DELETE_ERROR', `Failed to rename file: ${absPath}`);
    }

    markSoftDeleted(ctx, doc, deletedPath);
  }

  ctx.journal.advance(journalId, 'file_written');
  ctx.journal.advance(journalId, 'indexed');

  let commitOutcome: CommitOutcome = { status: 'noop' };
  if (!skipGit) {
    if (mode === 'hard') {
      commitOutcome = await gitCommit(ctx, {
        action: 'delete',
        docId: id,
        docType: doc.docType,
        detail: 'hard',
        summary: `Hard deleted ${id as string}`,
        files: [absPath, ...retiredFiles],
        changed: true,
      });
    } else {
      const deletedPath = path.join(path.dirname(absPath), `_deleted_${path.basename(absPath)}`);
      commitOutcome = await gitCommit(ctx, {
        action: 'delete',
        docId: id,
        docType: doc.docType,
        detail: 'soft',
        summary: `Soft deleted ${id as string}`,
        files: [absPath, deletedPath, ...retiredFiles],
        changed: true,
      });
    }
  }

  const result: DeleteResult = {
    docId: id,
    docType: doc.docType,
    mode,
    filePath: doc.filePath,
    // In skipGit mode the bulk wrapper owns the commit; the per-record file
    // mutation is already durable. Bulk path sets its own writeDurable based
    // on the trailing single commit.
    writeDurable: commitOutcome.status !== 'failed',
  };
  if (commitOutcome.status === 'failed') {
    result.commitFailure = { code: commitOutcome.code, message: commitOutcome.message, action: 'delete' };
  }
  return ok(result);
}

/**
 * 0.7.10 — bulk delete with single-commit atomicity. Mirrors the bulkUpdate
 * pattern: each record runs through deleteDocument with skipGit:true, then
 * one trailing commit stages every affected path (the renamed `_deleted_*`
 * for soft, or the unlinked original for hard). Per-record failures collect
 * and do NOT abort the batch.
 */
export async function bulkDelete(
  ctx: EngineContext,
  docIds: string[],
  mode: 'soft' | 'hard',
): Promise<Result<BulkDeleteResult>> {
  const succeeded: BulkDeleteResult['succeeded'] = [];
  const failed: BulkDeleteResult['failed'] = [];
  const allFiles: string[] = [];

  for (const rawId of docIds) {
    const id = toDocId(rawId);
    // Capture the doc BEFORE the delete so we know the original on-disk
    // path even after a soft-delete rename has moved the row's file_path.
    const docBefore = ctx.backend.getDocument(id);
    const originalAbsPath = docBefore
      ? path.join(ctx.projectRoot, docBefore.filePath as string)
      : null;

    const result = await deleteDocument(ctx, id, mode, true);
    if (!result.ok) {
      failed.push({ docId: rawId, error: result.errors.map(e => e.message).join('; ') });
      continue;
    }

    succeeded.push({
      docId: rawId,
      docType: result.value.docType as string,
      filePath: result.value.filePath as string,
      mode,
    });

    if (originalAbsPath) {
      if (mode === 'hard') {
        allFiles.push(originalAbsPath);
      } else {
        const dir = path.dirname(originalAbsPath);
        const base = path.basename(originalAbsPath);
        allFiles.push(originalAbsPath);
        allFiles.push(path.join(dir, `_deleted_${base}`));
      }
    }
  }

  let commitFailure: CommitFailureDetail | undefined;
  let writeDurable = true;
  allFiles.push(...ctx.retiredIds.commitPaths());
  const first = succeeded[0];
  if (first) {
    const outcome = await gitCommit(ctx, {
      action: 'delete',
      docId: toDocId(first.docId),
      docType: first.docType as DocType,
      detail: `bulk:${mode}:${succeeded.length}`,
      summary: `Bulk ${mode}-deleted ${succeeded.length} records`,
      files: allFiles,
      changed: true,
    });
    if (outcome.status === 'failed') {
      writeDurable = false;
      commitFailure = { code: outcome.code, message: outcome.message, action: 'delete' };
    }
  }

  const out: BulkDeleteResult = {
    succeeded,
    failed,
    totalRequested: docIds.length,
    writeDurable,
  };
  if (commitFailure) out.commitFailure = commitFailure;
  return ok(out);
}

// ---- Bulk operations ------------------------------------------------------

/** Files a bulk create writes at once. */
const BULK_WRITE_CONCURRENCY = 16;

interface PlannedCreate {
  index: number;
  id: string;
  docType: string;
  filePath: string;
  markdown: string;
  warnings: ValidationWarning[];
  journalId?: string | undefined;
}

/**
 * Bulk create runs each stage once for the whole batch: every record is checked
 * before any file is written, the files are written a few at a time, and the
 * index takes them in one transaction. Each record keeps its own journal entry,
 * so startup recovery finishes any that a crash interrupts.
 */
export async function bulkCreate(
  ctx: EngineContext,
  records: BulkCreateInput[],
): Promise<Result<BulkResult>> {
  const failed: BulkResult['failed'] = [];
  const planned = planBulkCreate(ctx, records, failed);

  // One journal append for the batch, before any file exists.
  const journalIds = ctx.journal.beginMany(planned.map(p => ({ op: 'create', docId: p.id, filePath: p.filePath })));
  planned.forEach((p, k) => { p.journalId = journalIds[k]; });

  const written: PlannedCreate[] = [];
  const unwritten: string[] = [];
  await forEachLimited(planned, BULK_WRITE_CONCURRENCY, async p => {
    try {
      await atomicCreate(p.filePath, p.markdown);
      written.push(p);
    } catch (e) {
      unwritten.push(p.journalId!);
      failed.push({ index: p.index, docId: p.id, error: isAlreadyExistsError(e)
        ? `DUPLICATE_DOC_ID: Document "${p.id}" already exists on disk`
        : `WRITE_ERROR: ${e instanceof Error ? e.message : String(e)}` });
    }
  });
  written.sort((a, b) => a.index - b.index);
  ctx.journal.completeMany(unwritten);
  ctx.journal.advanceMany(written.map(p => p.journalId!), 'file_written');

  const indexed = indexBulkCreates(ctx, written, failed);
  ctx.journal.advanceMany(indexed.map(p => p.journalId!), 'indexed');

  const succeeded: BulkResult['succeeded'] = indexed.map(p => {
    const entry: BulkResult['succeeded'][number] = {
      index: p.index,
      docId: p.id,
      docType: p.docType,
      filePath: path.relative(ctx.projectRoot, p.filePath),
      version: 1,
    };
    if (p.warnings.length > 0) entry.warnings = p.warnings;
    return entry;
  });
  failed.sort((a, b) => a.index - b.index);

  // Single git commit for all succeeded records
  const first = succeeded[0];
  let commitFailure: CommitFailureDetail | undefined;
  let writeDurable = true;
  if (first) {
    const outcome = await gitCommit(ctx, {
      action: 'create',
      docId: toDocId(first.docId),
      docType: first.docType as DocType,
      detail: `bulk:${succeeded.length}`,
      summary: `Bulk created ${succeeded.length} records`,
      files: indexed.map(p => p.filePath),
      changed: true,
    });
    if (outcome.status === 'failed') {
      writeDurable = false;
      commitFailure = { code: outcome.code, message: outcome.message, action: 'create' };
    }
  }

  const verification = await verifyBulkResults(ctx, succeeded, records.map(r => ({ fields: r.fields, body: r.body })));
  const warnings = aggregateBulkWarnings(succeeded);

  const result: BulkResult = { succeeded, failed, totalRequested: records.length, verification, warnings, writeDurable };
  if (commitFailure) result.commitFailure = commitFailure;
  return ok(result);
}

/** Checks every record and builds its file, touching nothing on disk but folders. */
function planBulkCreate(ctx: EngineContext, records: BulkCreateInput[], failed: BulkResult['failed']): PlannedCreate[] {
  const planned: PlannedCreate[] = [];
  // File names, folded where the file system ignores case, so two records of
  // one batch can never race for the same file.
  const caseFold = process.platform === 'win32' || process.platform === 'darwin';
  const claimed = new Set<string>();
  // A folder is checked once per call. The file inside it is then contained
  // too: a safe docId has no separators and cannot be "." or "..".
  const folders = new Map<string, string | null>();

  let i = -1;
  for (const rec of records) {
    i++;
    const dt = rec.docType as DocType;
    const regType = ctx.registry.types.get(dt);
    if (!regType) {
      failed.push({ index: i, docId: rec.docId ?? null, error: `Type "${rec.docType}" not in registry` });
      continue;
    }

    const schema = ctx.schemaStore.getSchemaForType(dt);
    if (!schema) {
      failed.push({ index: i, docId: rec.docId ?? null, error: `No schema for type "${rec.docType}"` });
      continue;
    }
    const fieldsViolation = validateCallerFields(rec.fields);
    if (fieldsViolation) {
      failed.push({ index: i, docId: rec.docId ?? null, error: `${fieldsViolation.code}: ${fieldsViolation.message}` });
      continue;
    }

    // Lazy: explicit IDs and slugs skip the scan. Sequence IDs re-scan the
    // complete prefix range per record (plus this batch's accepted records),
    // exactly as createDocument does.
    const id = rec.docId ?? generateDocId(regType.idPrefix, rec.fields, seqPrefix => [
      ...ctx.backend.listDocIdsByPrefix(seqPrefix).map(existing => existing as string),
      ...ctx.retiredIds.withPrefix(seqPrefix),
      ...planned.map(p => p.id),
    ]);

    // 0.7.6 — same boundary check as createDocument.
    const idRejection = checkDocIdSafe(id);
    if (idRejection) {
      failed.push({ index: i, docId: id, error: `INVALID_DOC_ID: ${idRejection.message}` });
      continue;
    }

    const occupied = ctx.backend.getDocument(toDocId(id), { includeDeleted: true });
    if (occupied) {
      const error = occupied.deleted
        ? `Document "${id}" already exists as a soft-deleted record`
        : `Document "${id}" already exists`;
      failed.push({ index: i, docId: id, error });
      continue;
    }
    if (ctx.retiredIds.has(id)) {
      failed.push({ index: i, docId: id, error: `DUPLICATE_DOC_ID: ${retiredMessage(id)}` });
      continue;
    }

    const frontmatter: Record<string, unknown> = {
      ...rec.fields,
      doc_id: id,
      doc_type: rec.docType,
      schema: regType.schemaRef as string,
    };

    const validation = validateFrontmatter(frontmatter, schema, ctx.registry, undefined, { mode: 'write' });
    if (!validation.valid) {
      const msg = validation.errors.map(e => `${e.field}: ${e.message}`).join('; ');
      failed.push({ index: i, docId: id, error: msg });
      continue;
    }

    const markdown = generateDocument(frontmatter, schema, rec.body);
    const dirPath = path.join(ctx.projectRoot, regType.path);
    let folderError = folders.get(dirPath);
    if (folderError === undefined) {
      folderError = prepareFolder(ctx, dirPath);
      folders.set(dirPath, folderError);
    }
    if (folderError !== null) {
      failed.push({ index: i, docId: id, error: folderError });
      continue;
    }
    const fp = path.join(dirPath, `${id}.md`);
    const key = caseFold ? fp.toLowerCase() : fp;
    if (claimed.has(key)) {
      failed.push({ index: i, docId: id, error: `DUPLICATE_DOC_ID: Document "${id}" already exists earlier in this batch` });
      continue;
    }
    if (existsSync(fp)) {
      failed.push({ index: i, docId: id, error: `DUPLICATE_DOC_ID: Document "${id}" already exists on disk` });
      continue;
    }

    // Pre-flight parse: keep invalid records out of the batch before touching disk.
    const preflight = parseDocumentFromContent(markdown, toFilePath(fp), ctx.registry.subtypeMap);
    if (!preflight.ok) {
      failed.push({ index: i, docId: id, error: preflight.errors.map(e => e.message).join('; ') });
      continue;
    }
    const size = checkDocSize(fp, markdown);
    if (!size.ok) {
      failed.push({ index: i, docId: id, error: size.errors.map(e => `${e.code}: ${e.message}`).join('; ') });
      continue;
    }

    claimed.add(key);
    planned.push({ index: i, id, docType: rec.docType, filePath: fp, markdown, warnings: validation.warnings });
  }
  return planned;
}

/** Returns an error message, or null once the folder exists inside the project. */
function prepareFolder(ctx: EngineContext, dirPath: string): string | null {
  if (!isWritePathContainedIn(dirPath, ctx.projectRoot)) {
    return `PATH_OUTSIDE_PROJECT: write directory "${dirPath}" escapes the project root`;
  }
  try {
    if (!existsSync(dirPath)) mkdirSync(dirPath, { recursive: true });
  } catch (error) {
    return `WRITE_ERROR: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (!isWritePathContainedIn(dirPath, ctx.projectRoot)) {
    return `PATH_OUTSIDE_PROJECT: write directory "${dirPath}" escapes through a symbolic link`;
  }
  return null;
}

/**
 * Indexes the written files in one transaction, each in its own savepoint so a
 * failed record costs only itself. If the transaction cannot commit, none is
 * indexed; their files stay journaled, and the next start indexes them.
 */
function indexBulkCreates(ctx: EngineContext, written: PlannedCreate[], failed: BulkResult['failed']): PlannedCreate[] {
  if (written.length === 0) return [];
  const indexed: PlannedCreate[] = [];
  let batched = true;
  try { ctx.backend.beginBatch(); } catch { batched = false; }
  for (const p of written) {
    try {
      const result = indexContent(ctx, toFilePath(p.filePath), p.markdown);
      if (result.ok) indexed.push(p);
      else failed.push({ index: p.index, docId: p.id, error: `Index failed: ${result.errors.map(e => e.message).join('; ')}` });
    } catch (e) {
      failed.push({ index: p.index, docId: p.id, error: `Index failed: ${e instanceof Error ? e.message : String(e)}` });
    }
  }
  if (!batched) return indexed;
  try {
    ctx.backend.commitBatch();
  } catch (e) {
    const message = `Index failed: ${e instanceof Error ? e.message : String(e)}. The file was written and is indexed on the next start.`;
    for (const p of indexed) failed.push({ index: p.index, docId: p.id, error: message });
    return [];
  }
  return indexed;
}

async function forEachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await fn(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function bulkUpdate(
  ctx: EngineContext,
  updates: BulkUpdateInput[],
): Promise<Result<BulkResult>> {
  const succeeded: BulkResult['succeeded'] = [];
  const failed: BulkResult['failed'] = [];
  const allFiles: string[] = [];

  let j = -1;
  for (const upd of updates) {
    j++;
    const result = await updateDocument(
      ctx,
      upd.docId as DocId,
      upd.fields,
      upd.body,
      upd.appendBody,
      upd.expectedVersion,
      true,      // skipGit — single commit at the end
    );

    if (result.ok) {
      const doc = ctx.backend.getDocument(upd.docId as DocId);
      const fp = doc ? path.join(ctx.projectRoot, doc.filePath as string) : '';
      allFiles.push(fp);
      const entry: BulkResult['succeeded'][number] = {
        index: j,
        docId: upd.docId,
        docType: (doc?.docType ?? 'unknown') as string,
        filePath: doc?.filePath as string ?? '',
        version: result.value.version,
      };
      if (result.value.validation.warnings.length > 0) {
        entry.warnings = result.value.validation.warnings;
      }
      succeeded.push(entry);
    } else {
      const entry: BulkResult['failed'][number] = {
        index: j,
        docId: upd.docId,
        error: result.errors.map(e => e.message).join('; '),
      };
      const firstError = result.errors[0];
      if (firstError) {
        entry.code = firstError.code;
        if (firstError.details) entry.details = firstError.details as Record<string, unknown>;
      }
      failed.push(entry);
    }
  }

  // Single git commit for all succeeded records
  const first = succeeded[0];
  let commitFailure: CommitFailureDetail | undefined;
  let writeDurable = true;
  if (first) {
    const firstDoc = ctx.backend.getDocument(first.docId as DocId);
    const outcome = await gitCommit(ctx, {
      action: 'update',
      docId: toDocId(first.docId),
      docType: firstDoc?.docType ?? ('unknown' as DocType),
      detail: `bulk:${succeeded.length}`,
      summary: `Bulk updated ${succeeded.length} records`,
      files: allFiles,
    });
    if (outcome.status === 'failed') {
      writeDurable = false;
      commitFailure = { code: outcome.code, message: outcome.message, action: 'update' };
    }
  }

  const verification = await verifyBulkResults(ctx, succeeded, updates.map(u => ({ fields: u.fields ?? {}, body: u.body, appendBody: u.appendBody })));
  const warnings = aggregateBulkWarnings(succeeded);

  const result: BulkResult = { succeeded, failed, totalRequested: updates.length, verification, warnings, writeDurable };
  if (commitFailure) result.commitFailure = commitFailure;
  return ok(result);
}

/**
 * Flatten per-record warnings into a single array, prefixing `field` with
 * `{docId}.` so callers reading the top-level `warnings` channel can trace
 * each entry back to its record without cross-referencing.
 */
function aggregateBulkWarnings(succeeded: BulkResult['succeeded']): ValidationWarning[] {
  const out: ValidationWarning[] = [];
  for (const entry of succeeded) {
    if (!entry.warnings) continue;
    for (const w of entry.warnings) {
      out.push({ ...w, field: `${entry.docId}.${w.field}` });
    }
  }
  return out;
}

// ---- Read-back verification ------------------------------------------------

interface VerifyInput {
  fields: Record<string, unknown>;
  body?: string | undefined;
  appendBody?: string | undefined;
}

async function verifyBulkResults(
  ctx: EngineContext,
  succeeded: BulkResult['succeeded'],
  inputs: VerifyInput[],
): Promise<BulkVerification> {
  if (succeeded.length === 0) return { sampledIds: [], sampled: 0, passed: 0, mismatches: [] };

  // Deterministic sampling: all for ≤20, evenly spaced 10 for larger batches
  let sampleIndices: number[];
  if (succeeded.length <= 20) {
    sampleIndices = succeeded.map((_, i) => i);
  } else {
    const step = succeeded.length / 10;
    sampleIndices = [];
    for (let i = 0; i < 10; i++) {
      sampleIndices.push(Math.floor(i * step));
    }
  }

  const mismatches: BulkVerification['mismatches'] = [];
  const sampledIds: string[] = [];
  let passed = 0;

  for (const idx of sampleIndices) {
    const entry = succeeded[idx];
    if (!entry) continue;
    sampledIds.push(entry.docId);
    const input = inputs[entry.index];
    if (!input) { passed++; continue; }

    // 1. Verify document exists in backend index
    const doc = ctx.backend.getDocument(toDocId(entry.docId));
    if (!doc) {
      mismatches.push({ docId: entry.docId, field: '_index', expected: 'indexed', actual: 'not in backend' });
      continue;
    }

    // 2. Read frontmatter from disk and compare fields
    let fm: Record<string, unknown>;
    let rawBody: string | undefined;
    try {
      const absPath = path.join(ctx.projectRoot, doc.filePath as string);
      const raw = await readFile(absPath, 'utf-8');
      fm = parseMatter(raw).data as Record<string, unknown>;
      rawBody = extractBody(raw);
    } catch {
      mismatches.push({ docId: entry.docId, field: '_readable', expected: 'readable', actual: 'file read failed' });
      continue;
    }

    let docClean = true;

    for (const [key, expected] of Object.entries(input.fields)) {
      const actual = fm[key];
      if (!valuesMatch(expected, actual)) {
        mismatches.push({ docId: entry.docId, field: key, expected, actual: actual ?? null });
        docClean = false;
      }
    }

    // 3. Verify body if provided
    if (input.body !== undefined && rawBody !== undefined) {
      if (input.body.trim() !== rawBody.trim()) {
        mismatches.push({ docId: entry.docId, field: '_body', expected: `${input.body.length} chars`, actual: `${rawBody.length} chars` });
        docClean = false;
      }
    }
    if (input.appendBody !== undefined && rawBody !== undefined) {
      if (!rawBody.includes(input.appendBody.trim())) {
        mismatches.push({ docId: entry.docId, field: '_appendBody', expected: 'content present', actual: 'appended content not found' });
        docClean = false;
      }
    }

    // 4. Verify indexed fields match field_index
    const indexedFieldNames = Object.keys(input.fields);
    if (indexedFieldNames.length > 0) {
      const fieldValues = ctx.backend.getFieldValues([toDocId(entry.docId)], indexedFieldNames);
      const stored = fieldValues.get(entry.docId) ?? {};
      for (const [key, expected] of Object.entries(input.fields)) {
        const indexedValue = stored[key];
        if (indexedValue !== undefined && !valuesMatch(expected, indexedValue)) {
          mismatches.push({ docId: entry.docId, field: `_index.${key}`, expected, actual: indexedValue });
          docClean = false;
        }
      }
    }

    if (docClean) passed++;
  }

  return { sampledIds, sampled: sampledIds.length, passed, mismatches };
}

/** Canonical comparison that handles dates, arrays, and type coercion from gray-matter */
function valuesMatch(expected: unknown, actual: unknown): boolean {
  // Both nullish
  if (expected == null && actual == null) return true;
  if (expected == null || actual == null) return false;

  // Date handling: with the string-preserving YAML engine (parser/matter.ts),
  // parsed frontmatter values stay as strings. Dates only appear here if a
  // caller passed `new Date(...)` directly. When they do, accept either the
  // full ISO or the day-form representation on the opposite side — the
  // day-form arm keeps callers that read values before 0.6.7 compatible.
  if (actual instanceof Date) {
    const full = actual.toISOString();
    return String(expected) === full || String(expected) === full.slice(0, 10);
  }
  if (expected instanceof Date) {
    const full = expected.toISOString();
    return String(actual) === full || String(actual) === full.slice(0, 10);
  }

  // Arrays: deep compare via JSON
  if (Array.isArray(expected) && Array.isArray(actual)) {
    return JSON.stringify(expected) === JSON.stringify(actual);
  }

  // Numeric: compare as numbers if both are numeric
  if (typeof expected === 'number' && typeof actual === 'number') {
    return expected === actual;
  }
  if (typeof expected === 'number' && typeof actual === 'string') {
    return String(expected) === actual;
  }
  if (typeof expected === 'string' && typeof actual === 'number') {
    return expected === String(actual);
  }

  // Boolean
  if (typeof expected === 'boolean' || typeof actual === 'boolean') {
    return expected === actual;
  }

  // String fallback
  return String(expected) === String(actual);
}

/**
 * 0.7.10 — Hard-delete soft-deleted records older than the retention
 * threshold. Walks `findSoftDeletedBefore(olderThanIso, maxRecords)`, unlinks
 * each `_deleted_<file>.md` from disk, removes the row via the backend's
 * CASCADE-aware `removeDocument` (clears objects / relationships / blocks /
 * field_index in the same statement), and stages every removed path into a
 * single trailing commit. `scanned` reports the total matched before
 * maxRecords clipping — when scanned > purged.length the operator can see
 * the cemetery is bigger than the cap and chunk subsequent calls.
 */
export async function purgeSoftDeleted(
  ctx: EngineContext,
  olderThanIso: string,
  maxRecords: number,
): Promise<Result<PurgeSoftDeletedResult>> {
  // Probe scanned-count with a wider window so the result surfaces the true
  // cemetery size, not the clipped page. Cheap — same indexed query, larger
  // LIMIT. We materialize the clipped page separately for the purge itself.
  const allMatching = ctx.backend.findSoftDeletedBefore(olderThanIso, Number.MAX_SAFE_INTEGER);
  const scanned = allMatching.length;
  const targets = allMatching.slice(0, maxRecords);

  const purged: PurgeSoftDeletedResult['purged'] = [];
  const failed: PurgeSoftDeletedResult['failed'] = [];
  const allFiles: string[] = [];

  for (const doc of targets) {
    const absPath = path.join(ctx.projectRoot, doc.filePath as string);
    if (!isWritePathContainedIn(absPath, ctx.projectRoot)) {
      failed.push({
        docId: doc.docId as string,
        error: `PATH_OUTSIDE_PROJECT: document path "${absPath}" escapes the project root`,
      });
      continue;
    }
    // Normally retired at soft delete already; tombstones from older releases
    // are covered at startup, and this catches anything left.
    try {
      ctx.retiredIds.retire([{ docId: doc.docId as string, docType: doc.docType as string, reason: 'purged' }]);
    } catch (e) {
      failed.push({
        docId: doc.docId as string,
        error: `Cannot record the retired ID: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }
    const journalId = ctx.journal.begin('delete', doc.docId as string, absPath);
    ctx.journal.setFiles(journalId, [absPath]);
    try {
      await unlink(absPath);
    } catch (e) {
      // Only an already-missing file permits clearing the row. Preserve other
      // failures in the cemetery so the next purge can retry them.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        ctx.journal.complete(journalId);
        failed.push({
          docId: doc.docId as string,
          error: `Failed to unlink ${absPath}: ${e instanceof Error ? e.message : String(e)}`,
        });
        continue;
      }
    }
    ctx.journal.advance(journalId, 'file_written');
    try {
      ctx.backend.removeDocument(doc.docId);
    } catch (e) {
      failed.push({
        docId: doc.docId as string,
        error: `Failed to remove document row: ${e instanceof Error ? e.message : String(e)}`,
      });
      continue;
    }
    ctx.journal.advance(journalId, 'indexed');
    purged.push({
      docId: doc.docId as string,
      docType: doc.docType as string,
      filePath: doc.filePath as string,
    });
    allFiles.push(absPath);
  }

  allFiles.push(...ctx.retiredIds.commitPaths());
  let commitFailure: CommitFailureDetail | undefined;
  let writeDurable = true;
  const first = purged[0];
  if (first) {
    const outcome = await gitCommit(ctx, {
      action: 'delete',
      docId: toDocId(first.docId),
      docType: first.docType as DocType,
      detail: `purge:${purged.length}`,
      summary: `Purged ${purged.length} soft-deleted records older than ${olderThanIso}`,
      files: allFiles,
      changed: true,
    });
    if (outcome.status === 'failed') {
      writeDurable = false;
      commitFailure = { code: outcome.code, message: outcome.message, action: 'delete' };
    }
  }

  const result: PurgeSoftDeletedResult = {
    purged,
    failed,
    scanned,
    retentionThresholdIso: olderThanIso,
    writeDurable,
  };
  if (commitFailure) result.commitFailure = commitFailure;
  return ok(result);
}
