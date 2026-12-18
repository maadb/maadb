// ============================================================================
// Engine Context — shared state passed to all domain modules
// ============================================================================

import type { Registry, SchemaStore } from '../types.js';
import type { MaadBackend } from '../backend/index.js';
import type { GitLayer, CommitOptions, CommitOutcome } from '../git/index.js';
import type { CommitIdentity } from '../git/commit.js';
import type { OperationJournal } from './journal.js';
import type { EmbeddingProvider } from './semantic/types.js';
import type { HistoryRuntime } from '../history/types.js';
import type { RetiredIds } from './retired-ids.js';
import { logger } from './logger.js';
import { logCommitFailure } from '../logging.js';

/**
 * 0.6.10 — Mutable counters on the context so a write-path failure in
 * `gitCommit` can be surfaced through `maad_health` without plumbing state
 * back to the engine. Initialized once per engine init; bumped by `gitCommit`
 * on the 'failed' outcome.
 */
export interface CommitFailureTracker {
  count: number;
  lastAt: string | null;
  lastCode: string | null;
  lastMessage: string | null;
  lastAction: 'create' | 'update' | 'delete' | null;
  lastDocId: string | null;
}

export function newCommitFailureTracker(): CommitFailureTracker {
  return {
    count: 0,
    lastAt: null,
    lastCode: null,
    lastMessage: null,
    lastAction: null,
    lastDocId: null,
  };
}

export interface EngineContext {
  contractPreparationCache?: import('./contract-preparation-cache.js').ContractPreparationCache;
  projectRoot: string;
  registry: Registry;
  schemaStore: SchemaStore;
  backend: MaadBackend;
  gitLayer: GitLayer | null;
  journal: OperationJournal;
  /** 0.26.1 — doc_ids of deleted records, never issued again. */
  retiredIds: RetiredIds;
  readOnly: boolean;
  commitFailures: CommitFailureTracker;
  /** Present once the history runtime has been installed for this engine. */
  history?: HistoryRuntime;
  /**
   * 0.7.0 — Identity snapshot set per-operation by the MCP layer inside the
   * write mutex. When populated AND MAAD_COMMIT_IDENTITY is not "false",
   * gitCommit passes it through to the commit builder so commit messages
   * get role/token/agent/user lines appended.
   */
  commitIdentity?: CommitIdentity;
  /**
   * 0.8.0 — semantic retrieval gate. When true (MAAD_SEMANTIC_ENABLE on AND the
   * backend's semantic index loaded), the index path computes + persists
   * per-block text. False ⇒ the engine behaves exactly as pre-0.8.0.
   */
  semanticEnabled: boolean;
  /**
   * 0.8.0 — embedding provider for query-time embedding in semantic/hybrid
   * search. Absent ⇒ lexical-only (exact works; semantic/hybrid degrade).
   */
  embeddingProvider?: EmbeddingProvider;
}

/**
 * Run a history-policy commit and return the outcome. Before a history runtime
 * is installed, this falls back to the legacy direct Git behavior. If both the
 * runtime and gitLayer are absent, returns `noop`. When the commit fails,
 * the failure is logged on the ops channel AND tallied on
 * `ctx.commitFailures` so `maad_health` can surface it; the caller gets the
 * outcome back and can stamp `write_durable: false` on the MCP response.
 */
export async function gitCommit(ctx: EngineContext, opts: CommitOptions): Promise<CommitOutcome> {
  if (!ctx.history && !ctx.gitLayer) return { status: 'noop' };
  // 0.7.0 — Thread commit identity through when set by the MCP layer.
  // Engine-level direct callers (CLI imports, tests) leave ctx.commitIdentity
  // undefined; formatCommitMessage then emits the bare title.
  const enriched: CommitOptions = ctx.commitIdentity !== undefined
    ? { ...opts, identity: ctx.commitIdentity }
    : opts;
  const outcome = ctx.history
    ? await ctx.history.commit(enriched)
    : await ctx.gitLayer!.commit(enriched);
  if (!ctx.history && outcome.status !== 'failed') {
    ctx.journal.completeMany(ctx.journal.findIndexedByFiles(opts.files).map(entry => entry.id));
  }
  if (outcome.status === 'failed') {
    ctx.commitFailures.count++;
    ctx.commitFailures.lastAt = new Date().toISOString();
    ctx.commitFailures.lastCode = outcome.code;
    ctx.commitFailures.lastMessage = outcome.message;
    ctx.commitFailures.lastAction = opts.action;
    ctx.commitFailures.lastDocId = opts.docId as string;
    logCommitFailure({
      code: outcome.code,
      message: outcome.message,
      action: opts.action,
      doc_id: opts.docId as string,
      doc_type: opts.docType as string,
      file_count: opts.files.length,
    });
    // Keep the dev-facing log line so the existing logger.bestEffort signal
    // stays visible for humans tailing ops in non-JSON mode.
    logger.bestEffort('git', 'commit', `Git commit failed for ${opts.docId as string}: ${outcome.code} — ${outcome.message}`);
  }
  return outcome;
}
