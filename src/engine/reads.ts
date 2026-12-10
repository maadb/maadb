// ============================================================================
// Reads — getDocument, findDocuments, searchObjects, listRelated,
//         describe, summary, getSchema, schemaInfo
// ============================================================================

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { ok, singleErr, type Result } from '../errors.js';
import { logger } from './logger.js';
import {
  docId as toDocId,
  docType as toDocType,
  filePath as toFilePath,
  resolveSystemSortKey,
  SYSTEM_SORT_KEY_ALIASES,
  type DocId,
  type DocType,
  type SchemaDefinition,
  type DocumentQuery,
  type DocumentMatch,
  type ObjectQuery,
  type FilterCondition,
  type Relationship,
} from '../types.js';
import { extractBody } from '../writer/index.js';
import type { EngineContext } from './context.js';
import type {
  GetResult,
  FilterWarning,
  FindResult,
  FindPage,
  FindOptions,
  SearchResult,
  RelatedResult,
  DescribeResult,
  SummaryResult,
  SchemaInfoResult,
  VerifyResult,
  IntegrityCategory,
  IntegrityFindingDetail,
  IntegrityQuery,
  IntegrityResult,
  AggregateQuery,
  AggregateResult,
  JoinQuery,
  JoinResult,
  JoinResultRow,
  ChangesSinceQuery,
  ChangesPage,
  ChangesSinceParsedCursor,
  RelationshipPathQuery,
  RelationshipPathsResult,
  RelationshipPathNode,
  RelationshipPathEdge,
  RelationshipPathReference,
  RelationshipPathLimitName,
  RelationshipExtractionKind,
} from './types.js';
import { RELATIONSHIP_PATH_LIMITS } from './types.js';
import { readFrontmatter, readBlockContent, collectMarkdownFiles, readDocumentContent, DocumentReadPathError, computeNumericValue } from './helpers.js';

export async function getDocument(
  ctx: EngineContext,
  id: DocId,
  depth: 'hot' | 'warm' | 'cold',
  blockIdOrHeading?: string | undefined,
): Promise<Result<GetResult>> {
  const doc = ctx.backend.getDocument(id);
  if (!doc) return singleErr('FILE_NOT_FOUND', `Document "${id as string}" not found`);

  const frontmatter = await readFrontmatter(ctx.projectRoot, doc);

  const result: GetResult = {
    docId: doc.docId,
    docType: doc.docType,
    version: doc.version,
    updatedAt: doc.updatedAt,
    createdAt: doc.createdAt,
    depth,
    frontmatter,
  };

  if (depth === 'warm' && blockIdOrHeading) {
    const blocks = ctx.backend.getBlocks(id);
    const match = blocks.find(b =>
      (b.id as string) === blockIdOrHeading ||
      b.heading.toLowerCase() === blockIdOrHeading.toLowerCase()
    );
    if (match) {
      const content = await readBlockContent(ctx.projectRoot, doc, match.startLine, match.endLine, match.heading === '');
      result.block = {
        id: match.id as string | null,
        heading: match.heading,
        content,
      };
    }
  }

  if (depth === 'cold') {
    const absPath = path.join(ctx.projectRoot, doc.filePath as string);
    try {
      const raw = await readDocumentContent(ctx.projectRoot, doc);
      result.body = extractBody(raw);
    } catch (e) {
      if (e instanceof DocumentReadPathError) throw e;
      logger.degraded('reads', 'getDocument.cold', `Failed to read file for cold read: ${absPath}`, { error: e instanceof Error ? e.message : String(e) });
      result.body = '';
    }
  }

  return ok(result);
}

// 0.7.1 — hard caps on list-returning read tools. Prevents silent truncation
// when the MCP client's tool-output harness caps the response payload. Callers
// requesting above the cap get the clamped result plus `_meta.limit_clamped`
// in the MCP response, never a hidden partial.
export const MAX_QUERY_LIMIT = 500;
export const MAX_AGGREGATE_LIMIT = 2000;

// 0.7.1 R2 — recognized single-op filter set (excludes `between`, which is a
// compound shortcut desugared at expand time).
const ATOMIC_FILTER_OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'contains']);

// 0.7.1 R2 — validate and normalize a single field's filter input into a flat
// list of atomic FilterConditions. Input accepts:
//   - scalar (string/number, shorthand eq)
//   - single FilterCondition object ({op, value})
//   - 'between' shortcut ({op: "between", value: [lo, hi]}) → desugars to [gte, lte]
//   - array of FilterConditions (AND semantics; betweens inside are also desugared)
// After expansion, the backend sees only atomic ops — never between, never arrays
// of unvalidated shapes.
function normalizeFilterField(field: string, raw: unknown, comparison: FieldComparison | null): Result<FilterCondition[]> {
  // Scalar shorthand → eq
  if (typeof raw === 'string' || typeof raw === 'number') {
    return ok([{ op: 'eq', value: raw }]);
  }

  // Array-of-ops
  if (Array.isArray(raw)) {
    if (raw.length === 0) {
      return singleErr('FILTER_EMPTY_ARRAY', `filter for field "${field}" is an empty array`);
    }
    const out: FilterCondition[] = [];
    for (const item of raw) {
      const inner = normalizeFilterField(field, item, comparison);
      if (!inner.ok) return inner;
      out.push(...inner.value);
    }
    return ok(out);
  }

  // Object — must have op
  if (typeof raw !== 'object' || raw === null) {
    // Fallback: stringify scalar-ish value → eq
    return ok([{ op: 'eq', value: String(raw) }]);
  }
  const obj = raw as { op?: unknown; value?: unknown };
  if (typeof obj.op !== 'string') {
    return singleErr('FILTER_OP_INVALID', `filter for field "${field}" missing or non-string op`);
  }

  // Between — desugar to [gte, lte]
  if (obj.op === 'between') {
    if (!Array.isArray(obj.value) || obj.value.length !== 2) {
      return singleErr('FILTER_BETWEEN_INVALID', `between for field "${field}" requires a 2-tuple value`);
    }
    const [lo, hi] = obj.value as [unknown, unknown];
    if (lo === undefined || lo === null || hi === undefined || hi === null) {
      return singleErr('FILTER_BETWEEN_INVALID', `between for field "${field}" has null/undefined bound`);
    }
    if (comparison?.numeric) {
      // A numeric field orders its bounds as numbers: "9" comes before "10".
      const numericLo = filterNumber(lo, comparison.amount);
      const numericHi = filterNumber(hi, comparison.amount);
      if (numericLo !== null && numericHi !== null && numericLo > numericHi) {
        return singleErr('FILTER_BETWEEN_INVALID', `between for field "${field}": lo (${String(lo)}) > hi (${String(hi)})`);
      }
    } else {
      // Type-homogeneous lo > hi check (strings sort lexically; mixed types pass through).
      if (typeof lo === 'number' && typeof hi === 'number' && lo > hi) {
        return singleErr('FILTER_BETWEEN_INVALID', `between for field "${field}": lo (${lo}) > hi (${hi})`);
      }
      if (typeof lo === 'string' && typeof hi === 'string' && lo > hi) {
        return singleErr('FILTER_BETWEEN_INVALID', `between for field "${field}": lo ("${lo}") > hi ("${hi}")`);
      }
    }
    return ok([
      { op: 'gte', value: lo as number | string },
      { op: 'lte', value: hi as number | string },
    ]);
  }

  if (!ATOMIC_FILTER_OPS.has(obj.op)) {
    return singleErr('FILTER_OP_INVALID', `unknown filter op "${obj.op}" for field "${field}"`);
  }
  // Only op and value: the comparison keys are the engine's to set.
  return ok([{ op: obj.op, value: obj.value } as FilterCondition]);
}

export function expandFilters(
  raw: Record<string, unknown> | undefined,
  comparisonFor?: (field: string) => FieldComparison | null,
): Result<Record<string, FilterCondition[]>> {
  if (!raw || typeof raw !== 'object') return ok({});
  const out: Record<string, FilterCondition[]> = {};
  for (const [field, value] of Object.entries(raw)) {
    const result = normalizeFilterField(field, value, comparisonFor?.(field) ?? null);
    if (!result.ok) return result;
    out[field] = result.value;
  }
  return ok(out);
}

// How a field's indexed values compare across the types a filter can reach. A
// list compares by its item type. Without a docType a name can be a number on
// one type and text on another, so numeric and text can both be set.
interface FieldComparison {
  numeric: boolean;
  text: boolean;
  amount: boolean;
  date: boolean;
}

function fieldComparison(defs: Array<{ type: string; itemType: string | null; index: boolean }>): FieldComparison | null {
  const types = defs.filter(def => def.index).map(def => (def.type === 'list' ? def.itemType ?? 'string' : def.type));
  if (types.length === 0) return null;
  const isNumeric = (type: string): boolean => type === 'number' || type === 'amount';
  return {
    numeric: types.some(isNumeric),
    text: types.some(type => !isNumeric(type)),
    amount: types.includes('amount'),
    date: types.includes('date'),
  };
}

function plainNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

// computeNumericValue reads a leading number, which suits stored amounts, but
// must not turn a date bound into its year. Only a whole amount counts here.
const WHOLE_AMOUNT = /^(?:[^\d\s]{1,3}\s*)?\d[\d,]*(?:\.\d+)?(?:\s*[A-Za-z]{3})?$/;

function filterNumber(value: unknown, amount: boolean): number | null {
  const plain = plainNumber(value);
  if (plain !== null || !amount || typeof value !== 'string' || !WHOLE_AMOUNT.test(value.trim())) return plain;
  return computeNumericValue(value, 'amount');
}

// The first text value after every value in a date-only, month or year period,
// or null when the bound is not one. Dates compare as written, with no zone, so
// "2026-11-05T23:30:00-05:00" is in the 5th. Null for an impossible date.
function nextDatePeriod(bound: string): string | null {
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(bound);
  if (!match) return null;
  const year = Number(match[1]);
  if (year === 9999) return null;
  if (match[2] === undefined) return String(year + 1).padStart(4, '0');
  const month = Number(match[2]);
  if (month < 1 || month > 12) return null;
  if (match[3] === undefined) {
    return month < 12 ? `${match[1]}-${String(month + 1).padStart(2, '0')}` : `${String(year + 1).padStart(4, '0')}-01`;
  }
  const day = new Date(Date.UTC(year, month - 1, Number(match[3])));
  if (day.toISOString().slice(0, 10) !== bound) return null;
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

function typedCondition(condition: FilterCondition, comparison: FieldComparison, onNotNumeric: () => void): FilterCondition {
  const { numeric, text, amount, date } = comparison;
  const isRange = condition.op === 'gt' || condition.op === 'gte' || condition.op === 'lt' || condition.op === 'lte';

  if (numeric && text) {
    if (isRange) return { op: condition.op, value: condition.value, compare: 'row', numericValue: filterNumber(condition.value, amount) };
    if (condition.op === 'eq' || condition.op === 'neq') {
      return { op: condition.op, value: condition.value, compare: 'row', numericValue: plainNumber(condition.value) };
    }
    if (condition.op === 'in' && Array.isArray(condition.value)) {
      const numbers = condition.value.map(plainNumber).filter(value => value !== null);
      return { op: 'in', value: condition.value, compare: 'row', numericValue: numbers };
    }
    return condition;
  }

  if (numeric) {
    if (isRange) {
      const bound = filterNumber(condition.value, amount);
      if (bound !== null) return { op: condition.op, value: bound };
      onNotNumeric();
      return { op: condition.op, value: condition.value, compare: 'none' };
    }
    // Equality uses 'row' so a row indexed before it had a numeric_value still
    // matches by text. An amount with a currency stays exact: "9.50 USD" is not
    // "9.50 EUR".
    if (condition.op === 'eq' || condition.op === 'neq') {
      const exact = plainNumber(condition.value);
      if (exact !== null) return { op: condition.op, value: String(exact), compare: 'row', numericValue: exact };
      if (filterNumber(condition.value, amount) === null) onNotNumeric();
      return condition;
    }
    if (condition.op === 'in' && Array.isArray(condition.value)) {
      const values = condition.value.map(plainNumber);
      if (amount && values.includes(null)) {
        if (condition.value.some(value => filterNumber(value, amount) === null)) onNotNumeric();
        return condition;
      }
      if (values.includes(null)) onNotNumeric();
      const numbers = values.filter(value => value !== null);
      return { op: 'in', value: numbers.map(String), compare: 'row', numericValue: numbers };
    }
    return condition;
  }

  if (!isRange) return condition;
  const bound = String(condition.value);
  // Text order puts a time on the 5th after "2026-11-05", so lte and gt would
  // split that day. Compare against the next period instead.
  const next = date && (condition.op === 'lte' || condition.op === 'gt') ? nextDatePeriod(bound) : null;
  if (next !== null) return { op: condition.op === 'lte' ? 'lt' : 'gte', value: next };
  return { op: condition.op, value: bound };
}

export interface ResolvedFilters {
  filters: Record<string, FilterCondition[]>;
  warnings: FilterWarning[];
  /** Filtered fields that compare only as numbers (every indexed definition is number or amount). */
  numericFields: string[];
}

// expandFilters plus the schema: every condition compares by the field's type,
// and a filter that cannot match as written becomes a warning. The zero result
// stays, since refusing would fail a whole dashboard over one stale binding.
export function resolveFilters(
  ctx: EngineContext,
  docType: DocType | undefined,
  raw: Record<string, unknown> | undefined,
): Result<ResolvedFilters> {
  const types = docType ? [docType] : [...ctx.registry.types.keys()];
  const defsFor = (field: string) => types.flatMap(type => ctx.schemaStore.getSchemaForType(type)?.fields.get(field) ?? []);

  const expanded = expandFilters(raw, field => fieldComparison(defsFor(field)));
  if (!expanded.ok) return expanded;

  const filters: Record<string, FilterCondition[]> = {};
  const warnings: FilterWarning[] = [];
  const numericFields: string[] = [];
  for (const [field, conditions] of Object.entries(expanded.value)) {
    const defs = defsFor(field);
    if (defs.length === 0) warnings.push({ field, reason: 'undeclared' });
    else if (defs.some(def => !def.index)) warnings.push({ field, reason: 'unindexed' });

    const comparison = fieldComparison(defs);
    if (!comparison) {
      filters[field] = conditions;
      continue;
    }
    if (comparison.numeric && !comparison.text) numericFields.push(field);
    let notNumeric = false;
    filters[field] = conditions.map(condition => typedCondition(condition, comparison, () => { notNumeric = true; }));
    if (notNumeric) warnings.push({ field, reason: 'not_numeric' });
  }
  return ok({ filters, warnings, numericFields });
}

// 0.7.12 — sort contract validator. Accepts a system sort key (any alias in
// SYSTEM_SORT_KEY_ALIASES) regardless of docType, or an indexed schema field
// for the requested docType. Without docType, only system keys are accepted.
// Returns whether the resolved field sorts numerically (number/amount fields
// populate field_index.numeric_value) so the backend orders on the right column.
function validateSortBy(
  ctx: EngineContext,
  sortBy: string,
  docType: DocType | undefined,
): Result<{ numeric: boolean; isList: boolean }> {
  if (resolveSystemSortKey(sortBy) !== null) return ok({ numeric: false, isList: false });

  if (!docType) {
    return singleErr('UNSUPPORTED_SORT_FIELD',
      `sortBy '${sortBy}' is not a system sort key (${SYSTEM_SORT_KEY_ALIASES.join(', ')}). ` +
      `Provide docType to sort by an indexed schema field.`,
      undefined,
      { provided: sortBy, systemKeys: SYSTEM_SORT_KEY_ALIASES },
    );
  }

  const schema = ctx.schemaStore.getSchemaForType(docType);
  if (!schema) {
    return singleErr('UNSUPPORTED_SORT_FIELD',
      `sortBy '${sortBy}' cannot be validated: no schema loaded for docType '${docType}'.`,
      undefined,
      { provided: sortBy, docType },
    );
  }

  const field = schema.fields.get(sortBy);
  if (!field) {
    const indexedFields = [...schema.fields.values()]
      .filter(f => f.index)
      .map(f => f.name);
    return singleErr('UNSUPPORTED_SORT_FIELD',
      `sortBy '${sortBy}' is not a field on docType '${docType}'. ` +
      `Use a system sort key (${SYSTEM_SORT_KEY_ALIASES.join(', ')}) or an indexed field: ` +
      `[${indexedFields.join(', ')}].`,
      undefined,
      { provided: sortBy, docType, indexedFields, systemKeys: SYSTEM_SORT_KEY_ALIASES },
    );
  }

  if (!field.index) {
    const indexedFields = [...schema.fields.values()]
      .filter(f => f.index)
      .map(f => f.name);
    return singleErr('UNSUPPORTED_SORT_FIELD',
      `sortBy '${sortBy}' is a field on docType '${docType}' but not indexed. ` +
      `Indexed fields available: [${indexedFields.join(', ')}]. ` +
      `Or use a system sort key (${SYSTEM_SORT_KEY_ALIASES.join(', ')}).`,
      undefined,
      { provided: sortBy, docType, indexedFields, systemKeys: SYSTEM_SORT_KEY_ALIASES },
    );
  }

  return ok({
    numeric: field.type === 'number' || field.type === 'amount',
    isList: field.type === 'list',
  });
}

export function findDocuments(ctx: EngineContext, query: DocumentQuery, options: FindOptions & { includeTotal: false }): Result<FindPage>;
export function findDocuments(ctx: EngineContext, query: DocumentQuery, options: FindOptions | undefined): Result<FindResult | FindPage>;
export function findDocuments(ctx: EngineContext, query: DocumentQuery): Result<FindResult>;
export function findDocuments(ctx: EngineContext, query: DocumentQuery, options?: FindOptions): Result<FindResult | FindPage> {
  const includeTotal = options?.includeTotal !== false;
  // 0.7.1 R2 — validate + expand filters into atomic per-field arrays.
  const resolved = resolveFilters(ctx, query.docType, query.filters as Record<string, unknown> | undefined);
  if (!resolved.ok) return resolved;

  // 0.7.12 — sort contract. sortBy must be a system sort key (updated_at,
  // indexed_at, doc_id, doc_type, created_at + camelCase aliases) or an
  // indexed schema field of the requested docType. Unknown or unindexed keys
  // reject up front so callers don't silently get all-NULL ordering.
  let sortNumeric = false;
  let sortListField = false;
  if (query.sortBy !== undefined) {
    const sortValidation = validateSortBy(ctx, query.sortBy, query.docType);
    if (!sortValidation.ok) return sortValidation;
    sortNumeric = sortValidation.value.numeric;
    sortListField = sortValidation.value.isList;
  }

  let effectiveQuery: DocumentQuery = { ...query, filters: resolved.value.filters as any, sortNumeric, sortListField };
  let limitClamped: { requested: number; applied: number } | undefined;
  if (query.limit !== undefined && query.limit > MAX_QUERY_LIMIT) {
    limitClamped = { requested: query.limit, applied: MAX_QUERY_LIMIT };
    effectiveQuery = { ...effectiveQuery, limit: MAX_QUERY_LIMIT };
  }

  // Page size as the backend applies it (default 50, negatives floor to 0).
  const rawLimit = effectiveQuery.limit;
  const pageLimit = rawLimit === undefined || !Number.isFinite(rawLimit) ? 50 : Math.max(0, Math.trunc(rawLimit));
  const offset = effectiveQuery.offset === undefined || !Number.isFinite(effectiveQuery.offset)
    ? 0 : Math.max(0, Math.trunc(effectiveQuery.offset));

  let results: DocumentMatch[];
  let total: number | undefined;
  let hasMore: boolean;
  if (includeTotal) {
    results = ctx.backend.findDocuments(effectiveQuery);
    total = ctx.backend.countDocuments(effectiveQuery);
    hasMore = offset + results.length < total;
  } else {
    // 0.23.0 — skip the COUNT(*) scan. One extra row tells the caller
    // whether another page exists.
    results = ctx.backend.findDocuments({ ...effectiveQuery, limit: pageLimit + 1 });
    hasMore = results.length > pageLimit;
    if (hasMore) results = results.slice(0, pageLimit);
  }

  if (effectiveQuery.fields && effectiveQuery.fields.length > 0 && results.length > 0) {
    const docIds = results.map(r => r.docId);
    const fieldValues = ctx.backend.getFieldValues(docIds, effectiveQuery.fields);
    for (const match of results) {
      match.fields = fieldValues.get(match.docId as string) ?? {};
    }
  }

  const result: FindResult | FindPage = total !== undefined
    ? { total, results, hasMore }
    : { results, hasMore };
  if (resolved.value.warnings.length > 0) result.filterWarnings = resolved.value.warnings;
  if (limitClamped) result.limitClamped = limitClamped;
  // 0.24.0 — say how many records a numeric filter could not compare.
  if (query.docType !== undefined && resolved.value.numericFields.length > 0) {
    const unparsed = resolved.value.numericFields
      .map(field => ({ field, count: ctx.backend.countUnparsedNumeric(query.docType!, field) }))
      .filter(entry => entry.count > 0);
    if (unparsed.length > 0) result.unparsedValues = unparsed;
  }
  return ok(result);
}

export function searchObjects(ctx: EngineContext, query: ObjectQuery): Result<SearchResult> {
  const results = ctx.backend.findObjects(query);
  const total = ctx.backend.countObjects(query);
  return ok({ total, results });
}

export function listRelated(
  ctx: EngineContext,
  id: DocId,
  direction: 'outgoing' | 'incoming' | 'both',
  types?: DocType[] | undefined,
): Result<RelatedResult> {
  const rels = ctx.backend.getRelationships(id, direction);

  // Batch lookup all related doc IDs in one query
  const relatedIds = new Set<DocId>();
  for (const rel of rels) {
    if (rel.sourceDocId === id) relatedIds.add(rel.targetDocId);
    else relatedIds.add(rel.sourceDocId);
  }
  const docsMap = ctx.backend.getDocumentsByIds([...relatedIds]);

  const outgoing: RelatedResult['outgoing'] = [];
  const incoming: RelatedResult['incoming'] = [];

  for (const rel of rels) {
    if (rel.sourceDocId === id) {
      const targetDoc = docsMap.get(rel.targetDocId);
      const targetType = targetDoc?.docType ?? toDocType('unknown');
      if (!types || types.includes(targetType)) {
        outgoing.push({ docId: rel.targetDocId, docType: targetType, field: rel.field });
      }
    } else {
      const sourceDoc = docsMap.get(rel.sourceDocId);
      const sourceType = sourceDoc?.docType ?? toDocType('unknown');
      if (!types || types.includes(sourceType)) {
        incoming.push({ docId: rel.sourceDocId, docType: sourceType, field: rel.field });
      }
    }
  }

  return ok({ docId: id, outgoing, incoming });
}

export function relationshipPaths(
  ctx: EngineContext,
  query: RelationshipPathQuery,
): Result<RelationshipPathsResult> {
  const startDoc = ctx.backend.getDocument(query.startDocId);
  if (!startDoc) {
    return singleErr('FILE_NOT_FOUND', `Document "${query.startDocId as string}" not found`);
  }

  const limits: Record<RelationshipPathLimitName, number> = {
    maxDepth: query.maxDepth ?? RELATIONSHIP_PATH_LIMITS.maxDepth.default,
    maxNodes: query.maxNodes ?? RELATIONSHIP_PATH_LIMITS.maxNodes.default,
    maxEdges: query.maxEdges ?? RELATIONSHIP_PATH_LIMITS.maxEdges.default,
    maxPaths: query.maxPaths ?? RELATIONSHIP_PATH_LIMITS.maxPaths.default,
  };
  const limitNames = Object.keys(RELATIONSHIP_PATH_LIMITS) as RelationshipPathLimitName[];
  for (const name of limitNames) {
    const value = limits[name];
    const cap = RELATIONSHIP_PATH_LIMITS[name].cap;
    if (!Number.isInteger(value) || value < 1 || value > cap) {
      return singleErr(
        'INVALID_FIELDS',
        `${name} must be an integer from 1 through ${cap}`,
        undefined,
        { field: name, provided: value, minimum: 1, maximum: cap },
      );
    }
  }

  const direction = query.direction ?? 'outgoing';
  const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
  const fieldLabels = query.fieldLabels === undefined
    ? null
    : [...new Set(query.fieldLabels)].sort(compareText);
  const extractionKinds: RelationshipExtractionKind[] = [
    ...new Set<RelationshipExtractionKind>(query.extractionKinds ?? ['ref']),
  ]
    .sort(compareText);
  const fieldSet = fieldLabels === null ? null : new Set(fieldLabels);
  const kindSet = new Set(extractionKinds);

  const docCache = new Map<string, { docId: DocId; docType: DocType } | null>();
  docCache.set(startDoc.docId as string, { docId: startDoc.docId, docType: startDoc.docType });
  const getDoc = (id: DocId): { docId: DocId; docType: DocType } | null => {
    const key = id as string;
    if (docCache.has(key)) return docCache.get(key) ?? null;
    const row = ctx.backend.getDocument(id);
    const value = row ? { docId: row.docId, docType: row.docType } : null;
    docCache.set(key, value);
    return value;
  };

  const evidenceFor = (rel: Relationship): NonNullable<Relationship['evidence']> => rel.evidence ?? {
    sourceLine: null,
    sourceBlockId: null,
    origin: null,
  };
  const relationKey = (rel: Relationship): string => {
    const evidence = evidenceFor(rel);
    return JSON.stringify([
      rel.sourceDocId,
      rel.targetDocId,
      rel.field,
      rel.relationType,
      evidence.sourceLine,
      evidence.sourceBlockId,
      evidence.origin?.kind ?? null,
      evidence.origin?.name ?? null,
    ]);
  };
  const adjacent = (currentId: DocId): Relationship[] => {
    const seen = new Set<string>();
    return ctx.backend.getRelationships(currentId, direction, true)
      .filter(rel => kindSet.has(rel.relationType)
        && (fieldSet === null || fieldSet.has(rel.field)))
      .sort((a, b) => compareText(relationKey(a), relationKey(b)))
      .filter(rel => {
        const key = relationKey(rel);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  };

  const nodes = new Map<string, RelationshipPathNode>();
  nodes.set(startDoc.docId as string, {
    docId: startDoc.docId,
    docType: startDoc.docType,
    distance: 0,
    state: 'present',
  });
  const edges: RelationshipPathEdge[] = [];
  const edgeIds = new Map<string, string>();
  const reachedLimits = new Set<RelationshipPathLimitName>();
  const queue: Array<{ nodeIds: DocId[]; edgeKeys: string[] }> =
    query.targetDocId === startDoc.docId ? [] : [{
      nodeIds: [startDoc.docId],
      edgeKeys: [],
    }];
  const pathCandidates: Array<{ targetDocId: DocId; nodeIds: DocId[]; edgeKeys: string[] }> = [];
  let candidateCount = 0;

  if (query.targetDocId === startDoc.docId) {
    pathCandidates.push({ targetDocId: startDoc.docId, nodeIds: [startDoc.docId], edgeKeys: [] });
  }

  while (queue.length > 0) {
    const currentPath = queue.shift()!;
    const currentId = currentPath.nodeIds[currentPath.nodeIds.length - 1]!;
    const depth = currentPath.edgeKeys.length;
    const relations = adjacent(currentId);

    if (depth >= limits.maxDepth) {
      const hasDeeperStep = relations.some(rel => {
        const neighbor = rel.sourceDocId === currentId ? rel.targetDocId : rel.sourceDocId;
        return !currentPath.nodeIds.includes(neighbor);
      });
      if (hasDeeperStep) reachedLimits.add('maxDepth');
      continue;
    }

    for (const rel of relations) {
      const neighbor = rel.sourceDocId === currentId ? rel.targetDocId : rel.sourceDocId;
      if (currentPath.nodeIds.includes(neighbor)) continue;
      if (candidateCount >= limits.maxPaths) {
        reachedLimits.add('maxPaths');
        continue;
      }

      const neighborDoc = getDoc(neighbor);
      if (!nodes.has(neighbor as string) && nodes.size >= limits.maxNodes) {
        reachedLimits.add('maxNodes');
        continue;
      }

      const key = relationKey(rel);
      let edgeId = edgeIds.get(key);
      if (edgeId === undefined) {
        if (edges.length >= limits.maxEdges) {
          reachedLimits.add('maxEdges');
          continue;
        }
        edgeId = `edge-${String(edges.length + 1).padStart(4, '0')}`;
        edgeIds.set(key, edgeId);
        edges.push({
          edgeId,
          sourceDocId: rel.sourceDocId,
          targetDocId: rel.targetDocId,
          fieldLabel: rel.field,
          extractionKind: rel.relationType,
          evidence: evidenceFor(rel),
          targetState: getDoc(rel.targetDocId) ? 'present' : 'missing',
        });
      }

      if (!nodes.has(neighbor as string)) {
        nodes.set(neighbor as string, {
          docId: neighbor,
          docType: neighborDoc?.docType ?? null,
          distance: depth + 1,
          state: neighborDoc ? 'present' : 'missing',
        });
      }

      candidateCount++;
      const nextPath = {
        nodeIds: [...currentPath.nodeIds, neighbor],
        edgeKeys: [...currentPath.edgeKeys, key],
      };
      if (query.targetDocId === undefined || neighbor === query.targetDocId) {
        pathCandidates.push({ targetDocId: neighbor, ...nextPath });
      }
      if (neighborDoc && neighbor !== query.targetDocId) queue.push(nextPath);
    }
  }

  const paths: RelationshipPathReference[] = pathCandidates.map((path, index) => ({
    pathId: `path-${String(index + 1).padStart(4, '0')}`,
    targetDocId: path.targetDocId,
    nodeIds: path.nodeIds,
    edgeIds: path.edgeKeys.map(key => edgeIds.get(key)!),
  }));
  const targetDoc = query.targetDocId ? getDoc(query.targetDocId) : null;
  const targetReached = query.targetDocId === startDoc.docId
    || (query.targetDocId !== undefined && paths.some(path => path.targetDocId === query.targetDocId));
  const limitsReached = limitNames.filter(name => reachedLimits.has(name));

  return ok({
    contractVersion: 1,
    start: { docId: startDoc.docId, docType: startDoc.docType, state: 'present' },
    target: query.targetDocId ? {
      docId: query.targetDocId,
      docType: targetDoc?.docType ?? null,
      state: targetDoc ? 'present' : 'missing',
      reached: targetReached,
    } : null,
    direction,
    filters: { fieldLabels, extractionKinds },
    limits,
    nodes: [...nodes.values()].sort((a, b) => a.distance - b.distance
      || compareText(a.docId as string, b.docId as string)),
    edges,
    paths,
    truncation: { truncated: limitsReached.length > 0, limitsReached },
  });
}

export function describe(ctx: EngineContext): DescribeResult {
  const stats = ctx.backend.getStats();

  const registryTypes = [...ctx.registry.types.values()].map(rt => ({
    type: rt.name as string,
    path: rt.path,
    idPrefix: rt.idPrefix,
    schema: rt.schemaRef as string,
    docCount: stats.documentCountByType[rt.name as string] ?? 0,
  }));

  return {
    registryTypes,
    extractionPrimitives: [
      'entity', 'date', 'duration', 'amount', 'measure',
      'quantity', 'percentage', 'location', 'identifier', 'contact', 'media',
    ],
    totalDocuments: stats.totalDocuments,
    lastIndexedAt: stats.lastIndexedAt,
    subtypeInventory: ctx.backend.getSubtypeInventory(20),
    capabilities: {
      relationshipPaths: {
        tool: 'maad_relationship_paths',
        contractVersion: 1,
        defaults: {
          maxDepth: RELATIONSHIP_PATH_LIMITS.maxDepth.default,
          maxNodes: RELATIONSHIP_PATH_LIMITS.maxNodes.default,
          maxEdges: RELATIONSHIP_PATH_LIMITS.maxEdges.default,
          maxPaths: RELATIONSHIP_PATH_LIMITS.maxPaths.default,
        },
        caps: {
          maxDepth: RELATIONSHIP_PATH_LIMITS.maxDepth.cap,
          maxNodes: RELATIONSHIP_PATH_LIMITS.maxNodes.cap,
          maxEdges: RELATIONSHIP_PATH_LIMITS.maxEdges.cap,
          maxPaths: RELATIONSHIP_PATH_LIMITS.maxPaths.cap,
        },
        defaultExtractionKinds: ['ref'],
      },
    },
  };
}

export function summary(ctx: EngineContext): SummaryResult {
  const stats = ctx.backend.getStats();

  const types = [...ctx.registry.types.values()].map(rt => ({
    type: rt.name as string,
    count: stats.documentCountByType[rt.name as string] ?? 0,
    sampleIds: ctx.backend.getSampleDocIds(rt.name, 3).map(id => id as string),
  }));

  // Warnings: broken refs + invalid records, both cheap SQL counts. 0.7.17 —
  // validationErrors now reads the per-doc validity persisted at index time
  // (countInvalidDocuments) instead of re-reading and re-validating every file
  // on each summary() call. This is uncapped (the prior inline scan silently
  // stopped at 100k docs) and O(1) rather than O(N file reads). Index-time
  // validity is structural (precision enforcement is write-time only) — the
  // same posture as the read-mode validation this replaced.
  const brokenRefs = ctx.backend.countBrokenRefs();
  const validationErrors = ctx.backend.countInvalidDocuments();
  // 0.8.1 — partial/stale rows (annotation-capped bodies, over-byte-cap docs
  // serving their last indexed content), persisted at index time.
  const partialDocs = ctx.backend.countPartialDocuments();

  const emptyProject = ctx.registry.types.size === 0 && stats.totalDocuments === 0;

  return {
    types,
    totalDocuments: stats.totalDocuments,
    totalObjects: stats.totalObjects,
    totalRelationships: stats.totalRelationships,
    lastIndexedAt: stats.lastIndexedAt,
    warnings: { brokenRefs, validationErrors, partialDocs },
    emptyProject,
    bootstrapHint: emptyProject ? '_skills/architect-core.md' : null,
    readOnly: ctx.readOnly,
  };
}

export function getSchema(ctx: EngineContext, dt: DocType): SchemaDefinition | undefined {
  return ctx.schemaStore.getSchemaForType(dt);
}

export function schemaInfo(ctx: EngineContext, dt: DocType): Result<SchemaInfoResult> {
  const regType = ctx.registry.types.get(dt);
  if (!regType) return singleErr('UNKNOWN_TYPE', `Type "${dt as string}" not in registry`);

  const schema = ctx.schemaStore.getSchemaForType(dt);
  if (!schema) return singleErr('SCHEMA_NOT_FOUND', `No schema for type "${dt as string}"`);

  const fields: SchemaInfoResult['fields'] = [];
  for (const [name, field] of schema.fields) {
    let typeStr = field.type as string;
    if (field.type === 'ref' && field.target) typeStr = `ref -> ${field.target as string}`;
    if (field.type === 'list' && field.itemType) {
      typeStr = `list of ${field.itemType}`;
      if (field.target) typeStr += ` -> ${field.target as string}`;
    }

    const format = field.format ?? (field.type === 'amount' ? '<number> <currency> (e.g. 1250.00 USD; -1250.00 USD for a credit)' : undefined);

    // 0.7.0 — build entry with only the populated fields. Pre-0.7.0 serialized
    // null placeholders for every optional field, bloating the response.
    const entry: SchemaInfoResult['fields'][number] = {
      name,
      type: typeStr,
      required: schema.required.includes(name),
      indexed: field.index,
    };
    if (field.values !== null && field.values !== undefined) entry.values = field.values;
    if (field.target !== null && field.target !== undefined) entry.target = field.target as string;
    if (format !== undefined) entry.format = format;
    if (field.defaultValue !== null && field.defaultValue !== undefined) entry.default = field.defaultValue;
    // 0.6.7 precision hints — already omitted when null/unset.
    if (field.storePrecision !== null) entry.storePrecision = field.storePrecision;
    if (field.onCoarser !== null) entry.onCoarser = field.onCoarser;
    if (field.onFiner !== null) entry.onFiner = field.onFiner;
    if (field.displayPrecision !== null) entry.displayPrecision = field.displayPrecision;
    fields.push(entry);
  }

  const result: SchemaInfoResult = {
    type: dt as string,
    idPrefix: regType.idPrefix as string,
    schemaRef: regType.schemaRef as string,
    fields,
  };
  if (schema.template) {
    result.templateHeadings = schema.template.map(t => ({ level: t.level, text: t.text }));
  }
  return ok(result);
}

// 0.7.1 R1 — sentinel group key for records whose ref chain could not be
// fully resolved at query time (broken ref, null field, missing target).
// Surfaced as a group so data-quality issues stay visible to the caller
// rather than silently vanishing.
export const UNRESOLVED_GROUP_KEY = '__unresolved__';

const METRIC_OPS: readonly string[] = ['count', 'sum', 'avg', 'min', 'max'];

export function aggregate(ctx: EngineContext, query: AggregateQuery): Result<AggregateResult> {
  if (query.metric && !METRIC_OPS.includes(query.metric.op)) {
    return singleErr('METRIC_OP_INVALID', `Invalid metric op '${query.metric.op}'. Valid ops: ${METRIC_OPS.join(', ')}.`);
  }

  // 0.7.1 R2 — validate + expand filters into atomic per-field arrays.
  const resolved = resolveFilters(ctx, query.docType, query.filters as Record<string, unknown> | undefined);
  if (!resolved.ok) return resolved;
  const { warnings } = resolved.value;

  let effectiveQuery: AggregateQuery = { ...query, filters: resolved.value.filters as any };
  let limitClamped: { requested: number; applied: number } | undefined;
  if (query.limit !== undefined && query.limit > MAX_AGGREGATE_LIMIT) {
    limitClamped = { requested: query.limit, applied: MAX_AGGREGATE_LIMIT };
    effectiveQuery = { ...effectiveQuery, limit: MAX_AGGREGATE_LIMIT };
  }

  // R1 — ref-chain groupBy: "ref_field->ref_field->leaf_field". Arbitrary depth.
  // Chain detected by presence of '->' in the groupBy string. Dispatch to chain-aware
  // path; validate schema chain; aggregate at first hop via backend; resolve remaining
  // hops in the engine; merge groups that collapse to the same resolved key.
  if (effectiveQuery.groupBy.includes('->')) {
    const chained = aggregateWithRefChain(ctx, effectiveQuery, limitClamped);
    if (chained.ok && warnings.length > 0) chained.value.filterWarnings = warnings;
    return chained;
  }

  const opts = effectiveQuery.docType ? undefined : { totalsDocTypes: typesIndexingField(ctx, effectiveQuery.groupBy) };
  const result = ctx.backend.aggregate(effectiveQuery, opts);
  const unindexed = unindexedAggregateFields(ctx, effectiveQuery, effectiveQuery.groupBy);
  if (unindexed.length > 0) result.unindexedFields = unindexed;
  if (warnings.length > 0) result.filterWarnings = warnings;
  if (limitClamped) result.limitClamped = limitClamped;
  return ok(result);
}

function typesIndexingField(ctx: EngineContext, field: string): string[] {
  return [...ctx.registry.types.keys()]
    .filter(type => ctx.schemaStore.getSchemaForType(type)?.fields.get(field)?.index)
    .map(type => type as string);
}

// Fields the query reads from the index that are undeclared in scope, or that a
// type in scope declares without `index: true`. The count op reads no field. An
// unscoped metric is read only from the types that index the group field.
function unindexedAggregateFields(ctx: EngineContext, query: AggregateQuery, groupField: string): string[] {
  const isUnindexed = (field: string, types: DocType[]): boolean => {
    const defs = types.flatMap(type => ctx.schemaStore.getSchemaForType(type)?.fields.get(field) ?? []);
    return defs.length === 0 || defs.some(def => !def.index);
  };
  const unindexed: string[] = [];
  const groupTypes = query.docType ? [query.docType] : [...ctx.registry.types.keys()];
  if (isUnindexed(groupField, groupTypes)) unindexed.push(groupField);
  if (query.metric && query.metric.op !== 'count' && query.metric.field !== groupField) {
    const metricTypes = query.docType ? [query.docType] : typesIndexingField(ctx, groupField).map(toDocType);
    if (isUnindexed(query.metric.field, metricTypes)) unindexed.push(query.metric.field);
  }
  return unindexed;
}

// Hops of a validated chain whose field is not indexed. resolveRefChain reads the
// index, so these resolve to nothing and their records bin as unresolved.
function unindexedChainHops(ctx: EngineContext, docTypeArg: DocType, hops: string[]): string[] {
  const unindexed: string[] = [];
  let currentType = docTypeArg;
  for (const hop of hops) {
    const field = ctx.schemaStore.getSchemaForType(currentType)?.fields.get(hop);
    if (!field) break;
    if (!field.index) unindexed.push(hop);
    if (field.target) currentType = field.target;
  }
  return unindexed;
}

// ---------------------------------------------------------------------------
// R1 — ref-chain aggregate helpers
// ---------------------------------------------------------------------------

function splitRefChain(groupBy: string): string[] {
  return groupBy.split('->').map(s => s.trim());
}

function validateRefChain(
  ctx: EngineContext,
  docTypeArg: DocType | undefined,
  hops: string[],
): Result<true> {
  if (!docTypeArg) {
    return singleErr('SCHEMA_REF_CHAIN_INVALID', 'ref-chain groupBy requires an explicit docType');
  }
  if (hops.length < 2) {
    return singleErr('SCHEMA_REF_CHAIN_INVALID', 'ref-chain groupBy must have at least two segments');
  }
  for (const seg of hops) {
    if (!seg) return singleErr('SCHEMA_REF_CHAIN_INVALID', 'ref-chain segment is empty');
  }

  let currentType: DocType = docTypeArg;
  for (let i = 0; i < hops.length; i++) {
    const seg = hops[i]!;
    const schema = ctx.schemaStore.getSchemaForType(currentType);
    if (!schema) {
      return singleErr('SCHEMA_REF_CHAIN_INVALID', `no schema for type "${currentType as string}" at segment ${i} (${seg})`);
    }
    const field = schema.fields.get(seg);
    if (!field) {
      return singleErr('SCHEMA_REF_CHAIN_INVALID', `field "${seg}" not found on type "${currentType as string}"`);
    }
    const isLast = i === hops.length - 1;
    if (!isLast) {
      if (field.type !== 'ref') {
        return singleErr('SCHEMA_REF_CHAIN_INVALID', `non-leaf segment "${seg}" must be a ref field on "${currentType as string}" (got ${field.type})`);
      }
      if (!field.target) {
        return singleErr('SCHEMA_REF_CHAIN_INVALID', `ref field "${seg}" on "${currentType as string}" has no target`);
      }
      currentType = field.target;
    } else {
      // Leaf: allowed to be anything (typically string/enum/number). A leaf ref
      // is unusual but legal — callers get the target docId as the group key.
    }
  }
  return ok(true);
}

// Resolve a chain of hops starting from `startDocId`. Returns the leaf value
// (stringified) or null if any hop fails to resolve (broken ref, missing target,
// null field value).
function resolveRefChain(
  ctx: EngineContext,
  startDocId: string,
  hops: string[],
): string | null {
  let currentDocId = startDocId;
  for (let i = 0; i < hops.length; i++) {
    const field = hops[i]!;
    const isLast = i === hops.length - 1;
    const values = ctx.backend.getFieldValues([toDocId(currentDocId)], [field]);
    const v = values.get(currentDocId)?.[field];
    if (v === undefined || v === null || v === '') return null;
    const str = String(v);
    if (isLast) return str;
    currentDocId = str;
  }
  return null;
}

interface ChainGroupAccum {
  count: number;
  metricCount: number; // metric values seen; records with no value stay in count only
  sum: number;     // used for sum + avg
  min: number;     // used for min
  max: number;     // used for max
  minSet: boolean;
  maxSet: boolean;
}

function freshAccum(): ChainGroupAccum {
  return { count: 0, metricCount: 0, sum: 0, min: 0, max: 0, minSet: false, maxSet: false };
}

function aggregateWithRefChain(
  ctx: EngineContext,
  query: AggregateQuery,
  limitClamped: { requested: number; applied: number } | undefined,
): Result<AggregateResult> {
  const hops = splitRefChain(query.groupBy);

  const validation = validateRefChain(ctx, query.docType, hops);
  if (!validation.ok) return validation;

  // Aggregate at first hop (which we've validated is a ref field on query.docType).
  // The user's limit applies after the merge, so ask for every first-hop group up
  // to MAX_AGGREGATE_LIMIT. A merge that misses any of them gives wrong counts,
  // metrics and ranks that look complete, so more than that is an error.
  const firstHop = hops[0]!;
  const remainingHops = hops.slice(1);
  const requestedFinalLimit = query.limit ?? 50;

  const firstHopQuery: AggregateQuery = {
    groupBy: firstHop,
    limit: MAX_AGGREGATE_LIMIT,
  };
  if (query.docType !== undefined) firstHopQuery.docType = query.docType;
  if (query.metric !== undefined) firstHopQuery.metric = query.metric;
  if (query.filters !== undefined) firstHopQuery.filters = query.filters;

  const firstHopResult = ctx.backend.aggregate(firstHopQuery);
  if (firstHopResult.truncated) {
    return singleErr('AGGREGATE_LIMIT_EXCEEDED',
      `Cannot give correct groups for groupBy "${query.groupBy}": the matching records point to ${firstHopResult.groupsTotal} different "${firstHop}" values, and at most ${MAX_AGGREGATE_LIMIT} can be combined. Nothing was returned, because the groups would be incomplete. Add filters that match fewer records, for example a shorter date range, and run it once per range. A higher limit does not help.`,
      undefined,
      { groupBy: query.groupBy, field: firstHop, distinctValues: firstHopResult.groupsTotal, maxValues: MAX_AGGREGATE_LIMIT });
  }

  // Resolve each first-hop group (target docId) to a final leaf key; merge
  // accumulators across groups that resolve to the same key.
  const merged = new Map<string, ChainGroupAccum>();
  let unresolvedCount = 0;

  for (const group of firstHopResult.groups) {
    const resolved = resolveRefChain(ctx, group.value, remainingHops);
    const key = resolved ?? UNRESOLVED_GROUP_KEY;
    if (resolved === null) unresolvedCount++;

    const acc = merged.get(key) ?? freshAccum();
    acc.count += group.count;

    if (query.metric && group.metric !== null && group.metric !== undefined) {
      const m = group.metric;
      const metricCount = group.metricCount ?? group.count;
      acc.metricCount += metricCount;
      if (query.metric.op === 'sum') {
        acc.sum += m;
      } else if (query.metric.op === 'avg') {
        // Reconstruct per-group sum = avg * values, then re-divide at finalize.
        acc.sum += m * metricCount;
      } else if (query.metric.op === 'min') {
        acc.min = acc.minSet ? Math.min(acc.min, m) : m;
        acc.minSet = true;
      } else if (query.metric.op === 'max') {
        acc.max = acc.maxSet ? Math.max(acc.max, m) : m;
        acc.maxSet = true;
      }
      // count op: tracked in acc.count directly.
    }

    merged.set(key, acc);
  }

  if (unresolvedCount > 0) {
    logger.bestEffort('reads', 'aggregate.refChain',
      `${unresolvedCount} first-hop group(s) fell through to ${UNRESOLVED_GROUP_KEY} (broken ref or null target)`,
      { docType: String(query.docType), chain: hops.join('->'), unresolvedGroups: unresolvedCount });
  }

  // Finalize: compute metric values per merged group.
  const finalGroups: AggregateResult['groups'] = [];
  for (const [key, acc] of merged.entries()) {
    let metric: number | null | undefined;
    if (query.metric) {
      switch (query.metric.op) {
        case 'count': metric = acc.count; break;
        case 'sum':   metric = acc.metricCount > 0 ? acc.sum : null; break;
        case 'avg':   metric = acc.metricCount > 0 ? acc.sum / acc.metricCount : null; break;
        case 'min':   metric = acc.minSet ? acc.min : null; break;
        case 'max':   metric = acc.maxSet ? acc.max : null; break;
      }
    }
    const g: AggregateResult['groups'][number] = { value: key, count: acc.count };
    if (metric !== undefined) g.metric = metric;
    if (query.metric && query.metric.op !== 'count') g.metricCount = acc.metricCount;
    finalGroups.push(g);
  }

  // Sort to match backend behavior: metric desc when a metric is set (no value
  // last), count desc otherwise.
  finalGroups.sort((a, b) => {
    const aVal = query.metric ? (a.metric ?? -Infinity) : a.count;
    const bVal = query.metric ? (b.metric ?? -Infinity) : b.count;
    return aVal === bVal ? 0 : (bVal as number) - (aVal as number);
  });

  // Apply user's requested limit at the final (merged) stage.
  const limited = finalGroups.slice(0, requestedFinalLimit);

  // Totals come from the first-hop scope, so they do not depend on the merge or
  // the limit.
  const result: AggregateResult = {
    groups: limited,
    total: firstHopResult.total,
    groupsReturned: limited.length,
    groupsTotal: finalGroups.length,
    truncated: finalGroups.length > limited.length,
    missing: firstHopResult.missing,
  };
  if (firstHopResult.totalMetric !== undefined) result.totalMetric = firstHopResult.totalMetric;

  const unindexed = new Set([...unindexedChainHops(ctx, query.docType!, hops), ...unindexedAggregateFields(ctx, query, firstHop)]);
  if (unindexed.size > 0) result.unindexedFields = [...unindexed];
  if (limitClamped) result.limitClamped = limitClamped;
  return ok(result);
}

export function join(ctx: EngineContext, query: JoinQuery): Result<JoinResult> {
  // Step 1: Find source documents. Filters take the same shapes as maad_query
  // (between, in, shorthand), so they must expand to atomic conditions before
  // the backend — which throws on un-expanded shapes — sees them.
  const docQuery: DocumentQuery = { docType: query.docType };
  let filterWarnings: { filterWarnings?: FilterWarning[] } = {};
  if (query.filters) {
    const resolved = resolveFilters(ctx, query.docType, query.filters as Record<string, unknown>);
    if (!resolved.ok) return resolved;
    docQuery.filters = resolved.value.filters as NonNullable<DocumentQuery['filters']>;
    if (resolved.value.warnings.length > 0) filterWarnings = { filterWarnings: resolved.value.warnings };
  }
  if (query.limit) docQuery.limit = query.limit;
  if (query.offset) docQuery.offset = query.offset;

  const docs = ctx.backend.findDocuments(docQuery);
  const total = ctx.backend.countDocuments(docQuery);
  if (docs.length === 0) return ok({ total, results: [], ...filterWarnings });

  const docIds = docs.map(d => d.docId);

  // Step 2: Get projected fields from source docs
  const allSourceFields = [...(query.fields ?? []), ...query.refs];
  const sourceFieldValues = ctx.backend.getFieldValues(docIds, allSourceFields);

  // Step 3: Collect all ref target IDs and batch-fetch their fields
  const refTargetIds = new Set<string>();
  for (const [, fields] of sourceFieldValues) {
    for (const refField of query.refs) {
      const targetId = fields[refField];
      if (targetId) refTargetIds.add(targetId);
    }
  }

  // Get all requested ref fields across all targets
  const allRefFieldNames = new Set<string>();
  if (query.refFields) {
    for (const fieldNames of Object.values(query.refFields)) {
      for (const f of fieldNames) allRefFieldNames.add(f);
    }
  }

  const refFieldValues = refTargetIds.size > 0 && allRefFieldNames.size > 0
    ? ctx.backend.getFieldValues(
        [...refTargetIds].map(id => id as DocId),
        [...allRefFieldNames],
      )
    : new Map<string, Record<string, string>>();

  // Step 4: Assemble results
  const results: JoinResultRow[] = [];
  for (const doc of docs) {
    const srcFields = sourceFieldValues.get(doc.docId as string) ?? {};

    // Build source fields (excluding ref field names)
    const displayFields: Record<string, string> = {};
    for (const f of (query.fields ?? [])) {
      if (srcFields[f] !== undefined) displayFields[f] = srcFields[f];
    }

    // Build ref results
    const refs: Record<string, { docId: string; fields: Record<string, string> } | null> = {};
    for (const refField of query.refs) {
      const targetId = srcFields[refField];
      if (!targetId) {
        refs[refField] = null;
        continue;
      }

      const targetFields = refFieldValues.get(targetId) ?? {};
      const requestedRefFields = query.refFields?.[refField] ?? [];
      const filteredFields: Record<string, string> = {};
      for (const f of requestedRefFields) {
        if (targetFields[f] !== undefined) filteredFields[f] = targetFields[f];
      }

      refs[refField] = { docId: targetId, fields: filteredFields };
    }

    results.push({ docId: doc.docId as string, fields: displayFields, refs });
  }

  return ok({ total, results, ...filterWarnings });
}

// ---- Verify — fact-checking primitive --------------------------------------

export async function verifyField(
  ctx: EngineContext,
  id: DocId,
  field: string,
  expected: unknown,
): Promise<Result<VerifyResult>> {
  const doc = ctx.backend.getDocument(id);
  if (!doc) {
    return ok({
      grounded: false,
      claim: 'field',
      expected,
      actual: null,
      source: { docId: id as string, filePath: '' },
    });
  }

  const fm = await readFrontmatter(ctx.projectRoot, doc);
  const actual = fm[field] ?? null;

  // Canonical comparison (handles dates, arrays, type coercion).
  // For Date values, compare against full ISO string. Day-form fallback
  // kept so pre-0.6.7 callers passing day-form strings still match
  // records that happen to have been parsed as Date objects.
  const actualStr = actual instanceof Date ? actual.toISOString() : String(actual ?? '');
  const expectedStr = expected instanceof Date ? expected.toISOString() : String(expected ?? '');
  const grounded = actualStr === expectedStr
    || (actual instanceof Date && String(expected ?? '') === actual.toISOString().slice(0, 10))
    || (expected instanceof Date && String(actual ?? '') === expected.toISOString().slice(0, 10))
    || (Array.isArray(expected) && Array.isArray(actual) && JSON.stringify(expected) === JSON.stringify(actual));

  return ok({
    grounded,
    claim: 'field',
    expected,
    actual,
    source: { docId: id as string, filePath: doc.filePath as string },
  });
}

export function verifyCount(
  ctx: EngineContext,
  dt: DocType,
  expectedCount: number,
  filters?: Record<string, import('../types.js').FilterCondition>,
): Result<VerifyResult> {
  const query: DocumentQuery = { docType: dt, limit: 0 };
  let filterWarnings: { filterWarnings?: FilterWarning[] } = {};
  if (filters) {
    // Same contract as maad_query filters — expand before the backend sees them.
    const resolved = resolveFilters(ctx, dt, filters as Record<string, unknown>);
    if (!resolved.ok) return resolved;
    query.filters = resolved.value.filters as NonNullable<DocumentQuery['filters']>;
    if (resolved.value.warnings.length > 0) filterWarnings = { filterWarnings: resolved.value.warnings };
  }
  const actual = ctx.backend.countDocuments(query);

  return ok({
    grounded: actual === expectedCount,
    claim: 'count',
    expected: expectedCount,
    actual,
    source: 'query',
    ...filterWarnings,
  });
}

// ---- Verify mode: integrity (0.7.10) ---------------------------------------
// Walks markdown on disk, compares to the SQLite index, and reports five
// drift categories. Pure read — never writes to documents/objects/refs nor
// engine_meta. Reuses fileHash (sha256) from src/parser/index.ts and
// collectMarkdownFiles from helpers; no new walker, no new index column.

const ALL_INTEGRITY_CATEGORIES: IntegrityCategory[] = [
  'missing_in_index',
  'missing_on_disk',
  'hash_drift',
  'schema_drift',
  'broken_refs',
];

export async function verifyIntegrity(
  ctx: EngineContext,
  query: IntegrityQuery = {},
): Promise<Result<IntegrityResult>> {
  const startMs = Date.now();
  const verbose = query.verbose ?? false;
  const enabled = new Set<IntegrityCategory>(query.categories ?? ALL_INTEGRITY_CATEGORIES);

  // Optional filter narrows the verified set to docIds matching the query
  // (only records already indexed can match — missing_in_index for filtered
  // scopes is undefined and not reported when filter is in play).
  let allowedDocIds: Set<string> | null = null;
  let filterWarnings: FilterWarning[] = [];
  if (query.filter) {
    // Same contract as maad_query filters — expand before the backend sees them.
    const resolved = resolveFilters(ctx, query.docType, query.filter as Record<string, unknown>);
    if (!resolved.ok) return resolved;
    filterWarnings = resolved.value.warnings;
    const findQuery: DocumentQuery = { filters: resolved.value.filters as NonNullable<DocumentQuery['filters']> };
    if (query.docType) findQuery.docType = query.docType;
    // Page through every match: findDocuments defaults to 50 rows.
    allowedDocIds = new Set();
    const PAGE = 1000;
    for (let offset = 0; ; offset += PAGE) {
      const page = ctx.backend.findDocuments({ ...findQuery, limit: PAGE, offset });
      for (const match of page) allowedDocIds.add(match.docId as string);
      if (page.length < PAGE) break;
    }
  }

  const findings: Record<IntegrityCategory, number> = {
    missing_in_index: 0,
    missing_on_disk: 0,
    hash_drift: 0,
    schema_drift: 0,
    broken_refs: 0,
  };
  const details: IntegrityFindingDetail[] = [];
  // Keyed by docId for indexed docs, by basename(file, '.md') for
  // missing_in_index files (which have no row, so no docId). Mixed key space
  // is fine — Set semantics dedupe within each branch; missing_in_index files
  // by definition can't appear in any other branch.
  const unhealthyOnDisk = new Set<string>();
  const filesOnDisk = new Set<string>();
  let scanned = 0;

  for (const [typeName, regType] of ctx.registry.types) {
    if (query.docType && (typeName as string) !== (query.docType as string)) continue;

    const dirPath = path.join(ctx.projectRoot, regType.path);
    if (!existsSync(dirPath)) continue;

    const { files } = await collectMarkdownFiles(dirPath);
    for (const file of files) {
      // 0.7.12 — write-path canonicalizes file_path to forward slashes and
      // getDocumentByPath is now separator-tolerant, so the prior two-forms
      // dance is unnecessary. Look up by the canonical (forward-slash) form;
      // the backend's fallback handles any legacy backslash rows still in the
      // index from pre-0.7.12 Windows writes.
      const relPath = path.relative(ctx.projectRoot, file).split(path.sep).join('/');
      filesOnDisk.add(relPath);
      scanned++;

      const row = ctx.backend.getDocumentByPath(toFilePath(relPath));
      if (!row) {
        // filter scope is index-only — skip missing_in_index when filter active
        if (enabled.has('missing_in_index') && allowedDocIds === null) {
          const inferredDocId = path.basename(file, '.md');
          findings.missing_in_index++;
          unhealthyOnDisk.add(inferredDocId);
          if (verbose) {
            details.push({
              docId: inferredDocId,
              docType: typeName as string,
              finding: 'missing_in_index',
            });
          }
        }
        continue;
      }

      if (query.docId && (row.docId as string) !== (query.docId as string)) continue;
      if (allowedDocIds && !allowedDocIds.has(row.docId as string)) continue;

      let recordHasFinding = false;

      if (enabled.has('hash_drift')) {
        const raw = await readFile(file, 'utf-8');
        const diskHash = createHash('sha256').update(raw).digest('hex');
        if (diskHash !== row.fileHash) {
          findings.hash_drift++;
          recordHasFinding = true;
          if (verbose) {
            details.push({
              docId: row.docId as string,
              docType: row.docType as string,
              finding: 'hash_drift',
              expected: `sha256:${row.fileHash}`,
              actual: `sha256:${diskHash}`,
            });
          }
        }
      }

      if (enabled.has('schema_drift')) {
        const regForType = ctx.registry.types.get(row.docType);
        if (regForType && (row.schemaRef as string) !== (regForType.schemaRef as string)) {
          findings.schema_drift++;
          recordHasFinding = true;
          if (verbose) {
            details.push({
              docId: row.docId as string,
              docType: row.docType as string,
              finding: 'schema_drift',
              expected: regForType.schemaRef as string,
              actual: row.schemaRef as string,
            });
          }
        }
      }

      if (recordHasFinding) unhealthyOnDisk.add(row.docId as string);
    }
  }

  // 0.7.10 P5b — broken_refs is index-driven, not disk-driven. The
  // relationships table already carries every ref discovered at index time,
  // and `documents` is the authoritative source for "does target exist".
  // Earlier versions re-parsed every doc's frontmatter from disk inside the
  // per-file loop, which materialized ~7 property arrays per doc and held
  // ~80 MB of retained working set on a 2200-doc brain project. The bulk
  // query collapses that to a single SQL roundtrip returning only the
  // broken-ref rows. Index drift between disk and SQLite is a separate
  // category (hash_drift / missing_in_index) and is not this branch's
  // concern.
  if (enabled.has('broken_refs')) {
    const brokenRefRows = ctx.backend.getBrokenRefs();
    const bySource = new Map<string, { docType: string; broken: Record<string, string[]>; deleted: Record<string, string[]> }>();
    for (const r of brokenRefRows) {
      if (query.docType && r.sourceDocType !== (query.docType as string)) continue;
      if (query.docId && r.sourceDocId !== (query.docId as string)) continue;
      if (allowedDocIds && !allowedDocIds.has(r.sourceDocId)) continue;

      let entry = bySource.get(r.sourceDocId);
      if (!entry) {
        entry = { docType: r.sourceDocType, broken: {}, deleted: {} };
        bySource.set(r.sourceDocId, entry);
      }
      (entry.broken[r.field] ??= []).push(r.targetDocId);
      if (r.targetDeleted) (entry.deleted[r.field] ??= []).push(r.targetDocId);
    }
    for (const [sourceDocId, { docType, broken, deleted }] of bySource) {
      findings.broken_refs++;
      unhealthyOnDisk.add(sourceDocId);
      if (verbose) {
        details.push({
          docId: sourceDocId,
          docType,
          finding: 'broken_refs',
          actual: broken,
          ...(Object.keys(deleted).length > 0 ? { deletedTargets: deleted } : {}),
        });
      }
    }
  }

  if (enabled.has('missing_on_disk')) {
    const allStored = ctx.backend.getAllFileHashes();
    for (const [storedPath] of allStored) {
      const normalized = (storedPath as string).replace(/\\/g, '/');
      if (filesOnDisk.has(normalized)) continue;
      const doc = ctx.backend.getDocumentByPath(storedPath);
      if (!doc) continue;
      if (query.docType && (doc.docType as string) !== (query.docType as string)) continue;
      if (query.docId && (doc.docId as string) !== (query.docId as string)) continue;
      if (allowedDocIds && !allowedDocIds.has(doc.docId as string)) continue;
      findings.missing_on_disk++;
      if (verbose) {
        details.push({
          docId: doc.docId as string,
          docType: doc.docType as string,
          finding: 'missing_on_disk',
        });
      }
    }
  }

  const healthy = scanned - unhealthyOnDisk.size;

  const result: IntegrityResult = {
    scanned,
    healthy,
    findings,
    scopeFilters: {
      docType: query.docType ? (query.docType as string) : null,
      docId: query.docId ? (query.docId as string) : null,
      filter: query.filter ?? null,
      categories: query.categories ?? null,
    },
    completedAt: new Date().toISOString(),
    durationMs: Date.now() - startMs,
  };
  if (verbose) result.details = details;
  if (filterWarnings.length > 0) result.filterWarnings = filterWarnings;

  // 0.7.10 — stamp the result into engine_meta so maad_health.lastIntegrity*
  // can surface the most recent sweep without the operator re-running it.
  // Defensive: a backend write failure here must not poison the read result —
  // the observability fields are advisory, not load-bearing.
  if (!ctx.readOnly) try {
    ctx.backend.setMeta('last_integrity_sweep_at', result.completedAt);
    ctx.backend.setMeta('last_integrity_findings', JSON.stringify(result.findings));
  } catch {
    // best-effort — health surface tolerates a stale or absent value
  }

  return ok(result);
}

// ============================================================================
// changesSince — polling delta (0.5.0 R5).
// Strictly (updated_at, doc_id)-ordered. Cursor is opaque base64url-encoded
// JSON {u: updatedAt, d: docId}. Omitting cursor starts from the beginning.
// ============================================================================

const DEFAULT_CHANGES_LIMIT = 100;
const MAX_CHANGES_LIMIT = 1000;

export function encodeChangesCursor(cursor: ChangesSinceParsedCursor): string {
  const json = JSON.stringify({ u: cursor.updatedAt, d: cursor.docId });
  return Buffer.from(json, 'utf8').toString('base64url');
}

export function decodeChangesCursor(raw: string): Result<ChangesSinceParsedCursor> {
  let decoded: string;
  try {
    decoded = Buffer.from(raw, 'base64url').toString('utf8');
  } catch {
    return singleErr('INVALID_FIELDS', 'cursor is not valid base64url');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return singleErr('INVALID_FIELDS', 'cursor payload is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object') {
    return singleErr('INVALID_FIELDS', 'cursor payload is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.u !== 'string' || typeof obj.d !== 'string') {
    return singleErr('INVALID_FIELDS', 'cursor payload missing u/d fields');
  }
  return ok({ updatedAt: obj.u, docId: obj.d });
}

export function changesSince(ctx: EngineContext, query: ChangesSinceQuery): Result<ChangesPage> {
  const rawLimit = query.limit ?? DEFAULT_CHANGES_LIMIT;
  if (!Number.isFinite(rawLimit) || rawLimit <= 0) {
    return singleErr('INVALID_FIELDS', 'limit must be a positive integer');
  }
  const limit = Math.min(Math.floor(rawLimit), MAX_CHANGES_LIMIT);

  let parsedCursor: ChangesSinceParsedCursor | null = null;
  if (query.cursor !== undefined && query.cursor !== '') {
    const result = decodeChangesCursor(query.cursor);
    if (!result.ok) return result;
    parsedCursor = result.value;
  }

  // Query one extra row to detect hasMore without a second round-trip.
  const rows = ctx.backend.listChangesSince({
    cursor: parsedCursor,
    limit: limit + 1,
    docTypes: query.docTypes,
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  const changes = page.map((r) => ({
    docId: r.docId,
    docType: r.docType,
    updatedAt: r.updatedAt,
    // version == 1 → first materialization of the doc (create).
    // version  > 1 → subsequent update. Deletes are not emitted in 0.5.0
    // because the engine does not tombstone (see spec).
    operation: (r.version <= 1 ? 'create' : 'update') as 'create' | 'update',
  }));

  const nextCursor = hasMore && changes.length > 0
    ? encodeChangesCursor({
        updatedAt: changes[changes.length - 1]!.updatedAt,
        docId: changes[changes.length - 1]!.docId,
      })
    : null;

  return ok({ changes, nextCursor, hasMore });
}
