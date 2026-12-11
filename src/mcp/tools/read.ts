// ============================================================================
// Read tools — maad_get, maad_query, maad_search, maad_related, maad_schema,
//              maad_aggregate, maad_verify, maad_join
// ============================================================================

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { docId, docType, isValidPrimitive, PRIMITIVES, type ObjectQuery } from '../../types.js';
import { resultToResponse, errorResponse, attachMeta, guardResponseSize } from '../response.js';
import type { InstanceCtx } from '../ctx.js';
import { withEngine } from '../with-session.js';
import { hydrateQueryRows } from '../query-depth.js';
import { RELATIONSHIP_PATH_LIMITS } from '../../engine/types.js';

export function register(server: McpServer, ctx: InstanceCtx): number {
  server.registerTool('maad_get', {
    description: 'Reads a markdown-backed record at increasing depth: hot (frontmatter), warm (+block), cold (full body), full (resolved refs+objects+related, provisional composite).',
    inputSchema: z.object({
      docId: z.string().describe('Document ID to read'),
      depth: z.enum(['hot', 'warm', 'cold', 'full']).default('hot')
        .describe('hot=frontmatter, warm=+block, cold=full body, full=resolved refs+objects+related'),
      block: z.string().optional().describe('Block ID or heading (warm depth only)'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_get', args, async ({ engine }) => {
    if (args.depth === 'full') {
      return resultToResponse(await engine.getDocumentFull(docId(args.docId)), 'maad_get');
    }
    return resultToResponse(await engine.getDocument(docId(args.docId), args.depth, args.block ?? undefined), 'maad_get');
  }));

  server.registerTool('maad_query', {
    description: 'Finds documents by type with optional field filters and projection. Filters support shorthand eq, single-op, between shortcut, and array-of-ops (AND semantics). Use fields to return frontmatter values inline instead of chasing IDs. Set depth=cold to return record bodies inline (kills query-then-N-gets pattern), depth=full to return full composite (refs+objects+related) per row. filterWarnings names any filter that cannot match as written (reason undeclared, unindexed or not_numeric), so a low or zero total there does not mean the records are absent. unparsedValues [{ field, count }] counts records whose number or amount field holds a value that does not read as a number (for example "about a thousand"); a numeric filter on that field leaves them out, so query without that filter to see them.',
    inputSchema: z.object({
      docType: z.string().describe('Document type to query'),
      filters: z.any().optional().describe('Field filters. Shorthand: { status: "active" }. Single op: { opened_at: { op: "gte", value: "2026-01-01" } }. Range shortcut: { opened_at: { op: "between", value: ["2026-03-01", "2026-03-31"] } }. Array-of-ops (AND): { opened_at: [{op: "gte", value: "2026-03-01"}, {op: "lte", value: "2026-03-31"}] }. Ops: eq, neq, gt, gte, lt, lte, in, contains, between. Comparison follows the field type in the schema: a number or amount field compares as numbers even when the value is a string, and a date-only, month or year bound on a date field covers that whole period, with dates compared as written and no time zone conversion.'),
      fields: z.array(z.string()).optional().describe('Field names to return inline (e.g. ["name", "status"]). Indexed fields only.'),
      sortBy: z.string().optional().describe('System sort key (updated_at, indexed_at, doc_id, doc_type, created_at — camelCase aliases also accepted) OR an indexed schema field for the requested docType. Unknown / unindexed keys reject with UNSUPPORTED_SORT_FIELD instead of silently returning all-NULL ordering. Always emits a deterministic doc_id tie-breaker.'),
      sortOrder: z.enum(['asc', 'desc']).optional().describe('Sort direction (default desc)'),
      limit: z.number().int().min(1).optional().describe('Max results (default 50, capped at 500). Over-requests are clamped silently with _meta.limit_clamped set.'),
      offset: z.number().int().min(0).optional().describe('Skip first N results'),
      depth: z.enum(['hot', 'cold', 'full']).optional().describe('hot (default) = pointer + projected fields only; cold = adds body to each row; full = adds resolved composite (refs+objects+related). cold/full bound by depth_max_results (default 50, capped at 100) to prevent payload blowups.'),
      depthMaxResults: z.number().int().min(1).optional().describe('When depth=cold|full, hydrate at most N rows (default 50, capped at 100). Beyond cap, remaining rows return at hot depth.'),
      includeFilePath: z.boolean().optional().describe('Include filePath in each result row (default false — omitted to trim response size)'),
      includeTotal: z.boolean().optional().describe('Default true. Set false to skip counting every match: the response then has no total, only hasMore (true when another page exists). Use it when you page or need only the rows; the count is a large share of query time.'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_query', args, async ({ engine }) => {
    const query: import('../../types.js').DocumentQuery = { docType: docType(args.docType) };
    if (args.filters !== undefined) query.filters = args.filters as any;
    if (args.fields !== undefined) query.fields = args.fields;
    if (args.sortBy !== undefined) query.sortBy = args.sortBy;
    if (args.sortOrder !== undefined) query.sortOrder = args.sortOrder;
    if (args.limit !== undefined) query.limit = args.limit;
    if (args.offset !== undefined) query.offset = args.offset;
    const result = engine.findDocuments(query, { includeTotal: args.includeTotal !== false });
    // 0.7.0 — default-strip filePath to trim response size. Clients that
    // need the on-disk path opt in via includeFilePath:true. Backend still
    // produces the field; we drop it at the MCP boundary.
    let effective = result;
    if (result.ok && args.includeFilePath !== true) {
      const stripped = result.value.results.map(r => {
        const { filePath, ...rest } = r;
        void filePath;
        return rest;
      });
      const newValue: typeof result.value = {
        ...result.value,
        results: stripped as typeof result.value.results,
      };
      effective = { ok: true, value: newValue } as typeof result;
    }

    // 0.7.3 — depth hydration. Composite that kills the
    // query-then-N-gets agent pattern.
    let depthMeta: { depth: string; hydrated: number; capped?: boolean } | null = null;
    if (effective.ok && (args.depth === 'cold' || args.depth === 'full')) {
      const hydrateOpts: { depth: 'cold' | 'full'; depthMaxResults?: number } = { depth: args.depth };
      if (args.depthMaxResults !== undefined) hydrateOpts.depthMaxResults = args.depthMaxResults;
      const outcome = await hydrateQueryRows(engine, effective.value.results, hydrateOpts);
      const newValue: typeof effective.value = {
        ...effective.value,
        results: outcome.rows as typeof effective.value.results,
      };
      effective = { ok: true, value: newValue } as typeof effective;
      depthMeta = outcome.meta;
    }

    let response = resultToResponse(effective, 'maad_query');
    // 0.7.1 — surface engine limit-clamping in _meta, then guard response size.
    if (effective.ok && effective.value.limitClamped) {
      response = attachMeta(response, { limit_clamped: effective.value.limitClamped });
    }
    if (depthMeta) {
      response = attachMeta(response, { depth: depthMeta });
    }
    return guardResponseSize(response, { tool: 'maad_query' });
  }));

  server.registerTool('maad_search', {
    description: 'Searches indexed extracted objects (frontmatter fields + body [[type:value]] annotations — NOT raw body prose). Valid primitives: entity, date, duration, amount, measure, quantity, percentage, location, identifier, contact, media. Frontmatter string fields index as primitive=entity, subtype=<field-name> (e.g. a `client: cli-...` field is searchable as primitive=entity, subtype=client). Filter by primitive + optional subtype, then narrow with query (substring) or value (exact). Without query or value, returns ALL objects matching primitive/subtype.',
    inputSchema: z.object({
      primitive: z.string().describe('Extraction primitive. One of: entity, date, duration, amount, measure, quantity, percentage, location, identifier, contact, media.'),
      subtype: z.string().optional().describe('Subtype filter (person, org, attorney, etc.)'),
      query: z.string().optional().describe('Substring match on values (e.g. "Attorney" matches "Lead Attorney")'),
      value: z.string().optional().describe('Exact value match (must match the full extracted value)'),
      contains: z.string().optional().describe('Alias for query — substring match on values'),
      docId: z.string().optional().describe('Scope search to a single document'),
      limit: z.number().int().min(1).optional().describe('Max results (default 50)'),
      offset: z.number().int().min(0).optional().describe('Skip first N results'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_search', args, ({ engine }) => {
    if (!isValidPrimitive(args.primitive)) {
      return errorResponse([{
        code: 'INVALID_PRIMITIVE',
        message: `Unknown primitive '${args.primitive}'. Valid primitives: ${PRIMITIVES.join(', ')}. Frontmatter string fields index as primitive=entity, subtype=<field-name>.`,
        details: { provided: args.primitive, valid: PRIMITIVES as readonly string[] },
      }]);
    }
    const query: ObjectQuery = { primitive: args.primitive };
    if (args.subtype !== undefined) query.subtype = args.subtype;
    if (args.value !== undefined) query.value = args.value;
    const containsValue = args.query ?? args.contains;
    if (containsValue !== undefined) query.contains = containsValue;
    if (args.docId !== undefined) query.docId = docId(args.docId);
    if (args.limit !== undefined) query.limit = args.limit;
    if (args.offset !== undefined) query.offset = args.offset;
    return resultToResponse(engine.searchObjects(query), 'maad_search');
  }));

  server.registerTool('maad_related', {
    description: 'Returns documents connected to a given doc via ref fields.',
    inputSchema: z.object({
      docId: z.string().describe('Document ID'),
      direction: z.enum(['outgoing', 'incoming', 'both']).default('both')
        .describe('outgoing=docs this references, incoming=docs that reference this, both=all'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_related', args, ({ engine }) => {
    return resultToResponse(engine.listRelated(docId(args.docId), args.direction), 'maad_related');
  }));

  server.registerTool('maad_relationship_paths', {
    description: 'Traverses evidence-backed document relationships within the currently bound project. Deterministic and cycle-safe. Explicit ref edges are included by default; pass extractionKinds including mention to opt into inline mentions.',
    inputSchema: z.object({
      startDocId: z.string().describe('Document ID where traversal starts'),
      targetDocId: z.string().optional().describe('Optional document ID whose paths should be returned'),
      direction: z.enum(['outgoing', 'incoming', 'both']).default('outgoing')
        .describe('Direction to traverse relative to each reached document'),
      maxDepth: z.number().int().min(1).max(RELATIONSHIP_PATH_LIMITS.maxDepth.cap).optional()
        .describe('Maximum hops (default 2, hard cap 4)'),
      maxNodes: z.number().int().min(1).max(RELATIONSHIP_PATH_LIMITS.maxNodes.cap).optional()
        .describe('Maximum returned nodes including the start (default 50, hard cap 100)'),
      maxEdges: z.number().int().min(1).max(RELATIONSHIP_PATH_LIMITS.maxEdges.cap).optional()
        .describe('Maximum returned edges (default 100, hard cap 200)'),
      maxPaths: z.number().int().min(1).max(RELATIONSHIP_PATH_LIMITS.maxPaths.cap).optional()
        .describe('Maximum deterministic path candidates (default 25, hard cap 50)'),
      fieldLabels: z.array(z.string().min(1)).optional()
        .describe('Only traverse relationships whose stable source field label is listed'),
      extractionKinds: z.array(z.enum(['ref', 'mention'])).optional()
        .describe('Extraction kinds to include. Defaults to ref only; mention is opt-in.'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_relationship_paths', args, ({ engine }) => {
    const query: import('../../engine/types.js').RelationshipPathQuery = {
      startDocId: docId(args.startDocId),
      direction: args.direction,
    };
    if (args.targetDocId !== undefined) query.targetDocId = docId(args.targetDocId);
    if (args.maxDepth !== undefined) query.maxDepth = args.maxDepth;
    if (args.maxNodes !== undefined) query.maxNodes = args.maxNodes;
    if (args.maxEdges !== undefined) query.maxEdges = args.maxEdges;
    if (args.maxPaths !== undefined) query.maxPaths = args.maxPaths;
    if (args.fieldLabels !== undefined) query.fieldLabels = args.fieldLabels;
    if (args.extractionKinds !== undefined) query.extractionKinds = args.extractionKinds;
    const response = resultToResponse(engine.relationshipPaths(query), 'maad_relationship_paths');
    return guardResponseSize(response, {
      tool: 'maad_relationship_paths',
      hint: 'Reduce depth, node, edge, or path limits; or add field and extraction-kind filters',
    });
  }));

  server.registerTool('maad_schema', {
    description: 'Returns field definitions, required fields, enum values, ID prefix, and format hints for a type. Use before create/update to know what fields to pass and how to format values.',
    inputSchema: z.object({
      docType: z.string().describe('Document type'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_schema', args, ({ engine }) => {
    return resultToResponse(engine.schemaInfo(docType(args.docType)), 'maad_schema');
  }));

  server.registerTool('maad_aggregate', {
    description: 'Groups documents by a field and optionally computes a metric (count/sum/avg/min/max) on another field. Supports multi-hop ref chains in groupBy (e.g. "client->industry") for cross-doctype aggregates — resolves refs at query time, merges groups that collapse to the same leaf value. Use instead of iterating records for totals. total and totalMetric cover every record in scope and do not change with limit; a record in two groups of a list field counts once. Records with no indexed value for groupBy, or an empty one, appear in no group and are reported in missing { count, metric }. unindexedFields names any field that is undeclared or not indexed, including ref-chain hops: its values cannot be read, so missing does not mean those records have no value. totalMetric is null when the metric field has values but none are numeric. When truncated is true, groups holds groupsReturned of groupsTotal groups, so group values will not add up to the totals. A ref chain that points to more than 2000 different first-hop values fails with AGGREGATE_LIMIT_EXCEEDED instead of returning incomplete groups; add filters that match fewer records, such as a shorter date range. filterWarnings names any filter that cannot match as written (reason undeclared, unindexed or not_numeric), so a low or zero total there does not mean the records are absent.',
    inputSchema: z.object({
      docType: z.string().optional().describe('Document type to scope (optional; required for ref-chain groupBy)'),
      groupBy: z.string().describe('Field name or ref chain to group by. Single field: "status". Multi-hop chain: "client_id->industry" or "case_id->account_id->name". Each non-leaf segment must be a ref field on its parent type.'),
      metric: z.object({
        field: z.string().describe('Field to aggregate (must be indexed, numeric for sum/avg/min/max)'),
        op: z.enum(['count', 'sum', 'avg', 'min', 'max']).describe('Aggregation operation'),
      }).optional().describe('Optional metric to compute per group. Without this, returns count per group value.'),
      filters: z.any().optional().describe('Field filters (same format as maad_query — shorthand, single-op, between shortcut, array-of-ops with AND semantics).'),
      limit: z.number().int().min(1).optional().describe('Max groups to return (default 50, capped at 2000). Over-requests are clamped silently with _meta.limit_clamped set.'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_aggregate', args, ({ engine }) => {
    const query: import('../../engine/types.js').AggregateQuery = {
      groupBy: args.groupBy,
    };
    if (args.docType !== undefined) query.docType = docType(args.docType);
    if (args.metric !== undefined) query.metric = args.metric;
    if (args.filters !== undefined) query.filters = args.filters as any;
    if (args.limit !== undefined) query.limit = args.limit;
    const result = engine.aggregate(query);
    let response = resultToResponse(result, 'maad_aggregate');
    // 0.7.1 — surface engine limit-clamping in _meta, then guard response size.
    if (result.ok && result.value.limitClamped) {
      response = attachMeta(response, { limit_clamped: result.value.limitClamped });
    }
    return guardResponseSize(response, { tool: 'maad_aggregate' });
  }));

  server.registerTool('maad_verify', {
    description: 'Fact-check or audit. Three modes: (1) field — verify a specific field value on a document, (2) count — verify a document count for a type with optional filters, (3) integrity — sweep markdown on disk, compare to the SQLite index, and report five drift categories (missing_in_index, missing_on_disk, hash_drift, schema_drift, broken_refs). Field/count: use BEFORE stating any number, date, amount, or count as fact. Integrity: use after external git pulls, manual edits, or schema-pack version bumps to confirm the project is consistent. Count and integrity results carry filterWarnings when a filter cannot match as written, so a grounded zero there proves nothing.',
    inputSchema: z.object({
      mode: z.enum(['field', 'count', 'integrity']).describe('Verification mode'),
      docId: z.string().optional().describe('Document ID (required for field mode, optional scope filter for integrity mode)'),
      field: z.string().optional().describe('Field name to verify (required for field mode)'),
      expected: z.any().optional().describe('Expected value for the field (required for field mode)'),
      docType: z.string().optional().describe('Document type (required for count mode, optional scope filter for integrity mode)'),
      expectedCount: z.number().optional().describe('Expected document count (required for count mode)'),
      filters: z.any().optional().describe('Field filters (same format as maad_query). Used by count and integrity modes.'),
      // 0.7.10 — integrity mode inputs
      categories: z.array(z.enum([
        'missing_in_index',
        'missing_on_disk',
        'hash_drift',
        'schema_drift',
        'broken_refs',
      ])).optional().describe('Integrity mode: which finding categories to compute. Default: all five.'),
      verbose: z.boolean().optional().describe('Integrity mode: include per-record details[] in the response. Default false (summary only).'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_verify', args, async ({ engine }) => {
    if (args.mode === 'field') {
      if (!args.docId || !args.field || args.expected === undefined) {
        return resultToResponse({ ok: false, errors: [{ code: 'INVALID_ARGS', message: 'field mode requires docId, field, and expected' }] } as any, 'maad_verify');
      }
      return resultToResponse(await engine.verifyField(docId(args.docId), args.field, args.expected), 'maad_verify');
    }
    if (args.mode === 'count') {
      if (!args.docType || args.expectedCount === undefined) {
        return resultToResponse({ ok: false, errors: [{ code: 'INVALID_ARGS', message: 'count mode requires docType and expectedCount' }] } as any, 'maad_verify');
      }
      return resultToResponse(engine.verifyCount(docType(args.docType), args.expectedCount, args.filters as any), 'maad_verify');
    }
    if (args.mode === 'integrity') {
      const integrityQuery: import('../../engine/types.js').IntegrityQuery = {};
      if (args.docType !== undefined) integrityQuery.docType = docType(args.docType);
      if (args.docId !== undefined) integrityQuery.docId = docId(args.docId);
      if (args.filters !== undefined) integrityQuery.filter = args.filters as Record<string, import('../../types.js').FilterCondition>;
      if (args.categories !== undefined) integrityQuery.categories = args.categories;
      if (args.verbose !== undefined) integrityQuery.verbose = args.verbose;
      return resultToResponse(await engine.verifyIntegrity(integrityQuery), 'maad_verify');
    }
    return resultToResponse({ ok: false, errors: [{ code: 'INVALID_ARGS', message: 'mode must be "field", "count", or "integrity"' }] } as any, 'maad_verify');
  }));

  server.registerTool('maad_find_orphans', {
    description: 'Inventory records with broken refs — frontmatter ref fields pointing at docIds that do not exist in the index. Convenience wrapper over maad_verify integrity mode (categories: ["broken_refs"], verbose: true). Use before any repair workflow to see what would be cleaned up.',
    inputSchema: z.object({
      docType: z.string().optional().describe('Restrict scan to one docType'),
      docId: z.string().optional().describe('Restrict scan to a single record'),
      filters: z.any().optional().describe('Field filters (same format as maad_query). Only records already in the index are in scope when filter is set.'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_find_orphans', args, async ({ engine }) => {
    const integrityQuery: import('../../engine/types.js').IntegrityQuery = {
      categories: ['broken_refs'],
      verbose: true,
    };
    if (args.docType !== undefined) integrityQuery.docType = docType(args.docType);
    if (args.docId !== undefined) integrityQuery.docId = docId(args.docId);
    if (args.filters !== undefined) integrityQuery.filter = args.filters as Record<string, import('../../types.js').FilterCondition>;
    return resultToResponse(await engine.verifyIntegrity(integrityQuery), 'maad_find_orphans');
  }));

  server.registerTool('maad_join', {
    description: 'Queries documents and follows ref fields to return projected fields from both source and target records in one call. Eliminates N+1 round-trips. Example: all cases with their client name and attorney name. filterWarnings names any filter that cannot match as written (reason undeclared, unindexed or not_numeric).',
    inputSchema: z.object({
      docType: z.string().describe('Source document type to query'),
      refs: z.array(z.string()).describe('Ref field names to follow (e.g. ["client", "assigned_attorney"])'),
      fields: z.array(z.string()).optional().describe('Fields to return from source documents'),
      refFields: z.record(z.string(), z.array(z.string())).optional().describe('Fields to return from each ref target: { "client": ["name", "industry"], "assigned_attorney": ["first_name"] }'),
      filters: z.any().optional().describe('Field filters on source documents (same format as maad_query)'),
      limit: z.number().int().min(1).optional().describe('Max results (default 50)'),
      offset: z.number().int().min(0).optional().describe('Skip first N results'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_join', args, ({ engine }) => {
    const query: import('../../engine/types.js').JoinQuery = {
      docType: docType(args.docType),
      refs: args.refs,
    };
    if (args.fields !== undefined) query.fields = args.fields;
    if (args.refFields !== undefined) query.refFields = args.refFields;
    if (args.filters !== undefined) query.filters = args.filters as any;
    if (args.limit !== undefined) query.limit = args.limit;
    if (args.offset !== undefined) query.offset = args.offset;
    return resultToResponse(engine.join(query), 'maad_join');
  }));

  server.registerTool('maad_changes_since', {
    description: 'Polling delta. Returns records with updated_at > cursor, ordered (updated_at ASC, doc_id ASC). Omit cursor to start. Pass nextCursor back verbatim to paginate; hasMore signals more pages. Operation: create | update (deletes not emitted).',
    inputSchema: z.object({
      cursor: z.string().optional().describe('Opaque cursor from a previous response. Omit on first call.'),
      limit: z.number().int().positive().optional().describe('Max changes per page (default 100, max 1000).'),
      docTypes: z.array(z.string()).optional().describe('Filter to these document types only.'),
      project: z.string().optional().describe('Project name (multi-project mode only)'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_changes_since', args, ({ engine }) => {
    const q: import('../../engine/types.js').ChangesSinceQuery = {};
    if (args.cursor !== undefined) q.cursor = args.cursor;
    if (args.limit !== undefined) q.limit = args.limit;
    if (args.docTypes !== undefined) q.docTypes = args.docTypes;
    return resultToResponse(engine.changesSince(q), 'maad_changes_since');
  }));

  // 0.8.0 — semantic retrieval. One primitive, one ranked list out; the agent
  // selects the mode and that choice lands in the audit trail.
  server.registerTool('maad_semantic_search', {
    description: 'Meaning-based retrieval over record bodies (block-level) with a 3-mode dial. mode=exact: lexical BM25 only — deterministic, touches no model, best for known-item lookup (precision). mode=semantic: vector similarity — best for free-form/exploratory research (recall). mode=hybrid: both legs fused via Reciprocal Rank Fusion (balanced). The agent picks the mode (it lands in the audit trail). Returns documents ranked by their best-matching block, each with heading + snippet. Requires MAAD_SEMANTIC_ENABLE; semantic/hybrid need an embedding provider, else they degrade to the lexical leg (response _meta.degraded is set).',
    inputSchema: z.object({
      query: z.string().describe('Natural-language or keyword query.'),
      mode: z.enum(['exact', 'hybrid', 'semantic']).default('exact')
        .describe('exact=BM25 lexical (no model, deterministic, precision); semantic=vector KNN (recall, exploratory); hybrid=RRF fusion of both (balanced).'),
      k: z.number().int().min(1).optional().describe('Max documents to return (default 10, capped at 500).'),
      filters: z.any().optional().describe('Scope filters (same format as maad_query).'),
      docType: z.string().optional().describe('Scope to a single document type.'),
      snippet: z.boolean().optional().describe('Include a matched snippet per result (default true).'),
      project: z.string().optional().describe('Project name (multi-project mode only).'),
    }),
  }, async (args, extra) => withEngine(ctx, extra, 'maad_semantic_search', args, async ({ engine }) => {
    const q: import('../../engine/semantic/types.js').SemanticSearchQuery = { query: args.query, mode: args.mode };
    if (args.k !== undefined) q.k = args.k;
    if (args.filters !== undefined) q.filters = args.filters as Record<string, unknown>;
    if (args.docType !== undefined) q.docType = args.docType;
    if (args.snippet !== undefined) q.snippet = args.snippet;
    const result = await engine.semanticSearch(q);
    let response = resultToResponse(result, 'maad_semantic_search');
    if (result.ok) {
      const meta: Record<string, unknown> = { mode: result.value.mode };
      if (result.value.degraded !== undefined) meta['degraded'] = result.value.degraded;
      response = attachMeta(response, meta);
    }
    return guardResponseSize(response, { tool: 'maad_semantic_search' });
  }));

  return 12;
}
