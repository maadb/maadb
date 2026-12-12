// ============================================================================
// Git Commit Builder
// Formats structured commit messages and auto-commits on write operations.
//
// CommitOutcome is a three-state discriminated union so callers can tell
// (a) we committed and here's the sha; (b) nothing was staged so no commit
// was needed (benign — e.g. an update that didn't actually change the file);
// (c) git failed and the working tree may now hold staged-but-uncommitted
// changes. Before 0.6.10 we returned `sha | null` and swallowed all errors
// silently — bulk_create races or a mid-run lock conflict would leave the
// engine ack'ing writes as durable while git quietly held staged state.
// ============================================================================

import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { CommitResult, SimpleGit } from 'simple-git';
import type { DocId, DocType, CommitSha } from '../types.js';
import { commitSha } from '../types.js';

/**
 * 0.7.3 — Per-invocation git identity. The engine should never
 * depend on the host user's `git config user.name/user.email` — when the host
 * lacks identity, every autoCommit silently fails with "Author identity
 * unknown" and the working tree drifts (observed 2026-04-23 on the brain-app
 * droplet: 21 staged-uncommitted files, gitClean=false stuck).
 *
 * Set GIT_AUTHOR_* / GIT_COMMITTER_* env vars per-invocation so simple-git
 * passes them to the spawned git process. These take precedence over
 * `git config` and don't require touching repo state. Defaults are stable
 * synthetic values; override per-deployment with MAAD_COMMIT_AUTHOR_NAME /
 * MAAD_COMMIT_AUTHOR_EMAIL.
 */
const DEFAULT_COMMIT_AUTHOR_NAME = 'maadb-engine';
const DEFAULT_COMMIT_AUTHOR_EMAIL = 'engine@maadb.local';

interface GitCommitIdentityEnv {
  GIT_AUTHOR_NAME: string;
  GIT_AUTHOR_EMAIL: string;
  GIT_COMMITTER_NAME: string;
  GIT_COMMITTER_EMAIL: string;
}

export function resolveCommitAuthor(env: NodeJS.ProcessEnv = process.env): GitCommitIdentityEnv {
  const name = env.MAAD_COMMIT_AUTHOR_NAME && env.MAAD_COMMIT_AUTHOR_NAME.length > 0
    ? env.MAAD_COMMIT_AUTHOR_NAME
    : DEFAULT_COMMIT_AUTHOR_NAME;
  const email = env.MAAD_COMMIT_AUTHOR_EMAIL && env.MAAD_COMMIT_AUTHOR_EMAIL.length > 0
    ? env.MAAD_COMMIT_AUTHOR_EMAIL
    : DEFAULT_COMMIT_AUTHOR_EMAIL;
  return {
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
  };
}

/**
 * The commit-identity env keys above. simple-git 4 guards every `GIT_*` key:
 * ambient ones are dropped from the child env, and explicitly supplied ones
 * throw unless listed in the instance's `allowEnvironment` option. GitLayer
 * allows exactly these four.
 */
export const GIT_IDENTITY_ENV_KEYS: readonly string[] = [
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
];

/**
 * Env vars simple-git refuses to pass to a spawned git process unless an
 * allowUnsafe* flag is set: the non-`git_` entries of the map in
 * @simple-git/argv-parser's parseEnv (`git_` keys are covered by the prefix
 * check in buildGitEnv; keys are matched case-insensitively). The engine never
 * needs any of them — it runs local plumbing commands that must never open an
 * editor, pager, ssh connection, or credential prompt — but several (EDITOR,
 * VISUAL, PAGER, GIT_ASKPASS) are present in every interactive shell and on
 * GitHub Actions runners, so they must be stripped rather than passed through.
 */
const UNSAFE_GIT_ENV_KEYS = new Set([
  'editor', 'visual', 'pager', 'prefix', 'ssh_askpass',
]);

/**
 * The environment for engine-spawned git processes: the parent env (PATH /
 * HOME / safe.directory must survive — simple-git's .env() REPLACES, not
 * augments) minus the unsafe keys above and every ambient `GIT_*` key, with
 * the commit identity merged over it. simple-git 4 drops ambient `GIT_*` keys
 * on its own, but throws if one arrives through .env(), so they are removed
 * here; only GIT_IDENTITY_ENV_KEYS reach git.
 */
export function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const lower = key.toLowerCase().trim();
    if (UNSAFE_GIT_ENV_KEYS.has(lower) || lower.startsWith('git_')) continue;
    env[key] = value;
  }
  return { ...env, ...resolveCommitAuthor() };
}

/**
 * 0.7.0 — Identity snapshot for commit-message enrichment. Populated from
 * the session's token when `MAAD_COMMIT_IDENTITY` is on (default true in
 * 0.7.0). Set to false in the
 * deploy env to opt out for cautious deployments.
 */
export interface CommitIdentity {
  role: string;
  tokenId?: string;
  agentId?: string;
  userId?: string;
}

export interface CommitOptions {
  action: 'create' | 'update' | 'delete';
  docId: DocId;
  docType: DocType;
  detail: string;
  summary: string;
  files: string[];
  identity?: CommitIdentity;
  /**
   * The caller changed these files' content (a create, a delete, or an update
   * whose bytes differ). autoCommit then commits without a git status first;
   * the status check runs only if the commit records nothing.
   */
  changed?: boolean;
}

/**
 * 0.6.10 — Three-state commit outcome. Replaces the prior `CommitSha | null`
 * return on autoCommit so callers can distinguish benign no-ops from real
 * failures that left staged changes uncommitted.
 */
export type CommitOutcome =
  | { status: 'committed'; sha: CommitSha }
  | { status: 'noop' }
  | { status: 'failed'; code: string; message: string };

/**
 * Windows caps a command line at 32,767 characters, and bulk writes and history
 * flushes can name thousands of paths. Past this budget, staging runs in several
 * calls and the commit, which must stay one call, reads its paths from a file.
 */
const MAX_PATHSPEC_CHARS = 16_000;

/** A commit subject names the change; the document holds the values. */
const MAX_SUMMARY_CHARS = 200;

function pathspecChunks(files: string[]): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chars = 0;
  for (const file of files) {
    if (chunk.length > 0 && chars + file.length + 1 > MAX_PATHSPEC_CHARS) {
      chunks.push(chunk);
      chunk = [];
      chars = 0;
    }
    chunk.push(file);
    chars += file.length + 1;
  }
  chunks.push(chunk);
  return chunks;
}

// One line, so a field value cannot add body lines beside the identity trailer.
function subjectSummary(summary: string): string {
  const line = summary.slice(0, MAX_SUMMARY_CHARS * 8).replace(/\s+/g, ' ').trim();
  if (summary.length <= MAX_SUMMARY_CHARS && line.length <= MAX_SUMMARY_CHARS) return line;
  return `${Array.from(line).slice(0, MAX_SUMMARY_CHARS).join('')}…`;
}

// Format: maad:<action> <doc_id> [<doc_type>] <detail> — <summary>
// With identity (0.7.0 MAAD_COMMIT_IDENTITY=true): title unchanged, body
// appended with role/token/agent/user lines so `git log --grep` queries on
// identity stay simple without polluting the summary line.
export function formatCommitMessage(opts: CommitOptions): string {
  const detail = opts.detail ? `${opts.detail} ` : '';
  const title = `maad:${opts.action} ${opts.docId as string} [${opts.docType as string}] ${detail}— ${subjectSummary(opts.summary)}`;
  if (!opts.identity) return title;
  const lines = [`role: ${opts.identity.role}`];
  if (opts.identity.tokenId !== undefined) lines.push(`token: ${opts.identity.tokenId}`);
  if (opts.identity.agentId !== undefined) lines.push(`agent: ${opts.identity.agentId}`);
  if (opts.identity.userId !== undefined) lines.push(`user: ${opts.identity.userId}`);
  return `${title}\n\n${lines.join('\n')}`;
}

/**
 * 0.7.0 — Default ON in 0.7.0 (0.6.10 removed the silent-commit-failure
 * concern that gated this). Operators opt
 * out with MAAD_COMMIT_IDENTITY=false.
 */
export function isCommitIdentityEnabled(): boolean {
  return process.env['MAAD_COMMIT_IDENTITY'] !== 'false';
}

// Parse a structured commit message back into components
const COMMIT_PARSE_REGEX = /^maad:(\w+)\s+([\w.-]+)\s+\[(\w+)\]\s*(.*?)\s*—\s*(.+)$/;

export interface ParsedCommitMessage {
  action: string;
  docId: string;
  docType: string;
  detail: string;
  summary: string;
}

export function parseCommitMessage(message: string): ParsedCommitMessage | null {
  const match = COMMIT_PARSE_REGEX.exec(message.split('\n')[0] ?? '');
  if (!match) return null;
  return {
    action: match[1]!,
    docId: match[2]!,
    docType: match[3]!,
    detail: match[4]!.trim(),
    summary: match[5]!.trim(),
  };
}

// The list lives in the Git directory, which is inside the project and is never
// part of the working tree. NUL separators keep any path literal.
async function withPathspecFile<T>(git: SimpleGit, files: string[], run: (listPath: string) => Promise<T>): Promise<T> {
  const gitDir = (await git.revparse(['--absolute-git-dir'])).trim();
  const listPath = path.join(gitDir, `maad-pathspec-${randomUUID()}`);
  await writeFile(listPath, files.join('\0'), { encoding: 'utf-8', flag: 'wx' });
  try {
    return await run(listPath);
  } finally {
    await rm(listPath, { force: true });
  }
}

function commitFromPathspecFile(git: SimpleGit, message: string, files: string[]): Promise<CommitResult> {
  return withPathspecFile(git, files, listPath => git.env(buildGitEnv()).commit(message, [], {
    '--pathspec-from-file': listPath,
    '--pathspec-file-nul': null,
  }));
}

// Whether any of the operation's paths has a staged change. Returns a failed
// outcome when git status itself fails.
async function hasStagedChange(git: SimpleGit, chunks: string[][]): Promise<boolean | CommitOutcome> {
  // Check if there's anything to commit. Update paths where the file
  // actually equals its on-disk form produce an empty staged list — this
  // is benign (record is durable; git history matches state).
  // Pathspec-scoped to the operation's files: unrelated staged content
  // (operator activity, a prior failed commit) must neither trip this
  // check nor be swept into the commit below under this op's message —
  // the maad:<action> subject line is the audit trail.
  let staged = false;
  // simple-git's StatusSummary.staged misses renames — `R` entries land in
  // `renamed[]` (with a parallel FileStatusSummary in `files[]` carrying
  // `index: 'R'`) and never appear in `staged[]`. Pre-0.7.10 this caused
  // soft-delete autoCommit to silently noop because soft-delete writes a
  // rename pair (cli-x.md → _deleted_cli-x.md) which git's rename detection
  // collapses. Fall back to the full files[] index column: anything other
  // than ' ' (clean) or '?' (untracked) is a real index entry the next
  // commit will pick up. The staged.length check stays as the fast path
  // (and to keep stubs that only populate `staged` working).
  try {
    for (const chunk of chunks) {
      const status = await git.status(['--', ...chunk]);
      staged = status.staged.length > 0
        || status.files.some(f => f.index !== ' ' && f.index !== '?');
      if (staged) break;
    }
  } catch (e) {
    return {
      status: 'failed',
      code: 'GIT_STATUS_FAILED',
      message: `git status failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  return staged;
}

export async function autoCommit(
  git: SimpleGit,
  opts: CommitOptions,
): Promise<CommitOutcome> {
  try {
    // Verbose staging emits output for changed paths, avoiding simple-git's
    // extra completion delay for silent commands. Output stays in its buffer.
    // `--` keeps a path that starts with '-' from being read as an option.
    const chunks = pathspecChunks(opts.files);
    try {
      if (chunks.length === 1) await git.add(['--verbose', '--', ...opts.files]);
      else await withPathspecFile(git, opts.files, list => git.raw(['add', '--verbose', `--pathspec-from-file=${list}`, '--pathspec-file-nul']));
    } catch (e) {
      return {
        status: 'failed',
        code: 'GIT_ADD_FAILED',
        message: `git add failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // A caller that knows the content changed skips the status probe: the
    // commit itself proves there was something to commit.
    if (!opts.changed) {
      const staged = await hasStagedChange(git, chunks);
      if (staged !== true) return staged === false ? { status: 'noop' } : staged;
    }

    const message = formatCommitMessage(opts);
    let result;
    try {
      // 0.7.3 — inject identity env so we never depend on the
      // host's `git config user.name/user.email`. See buildGitEnv for why
      // this merges over process.env and strips askpass vars.
      result = chunks.length === 1
        ? await git.env(buildGitEnv()).commit(message, ['--', ...opts.files])
        : await commitFromPathspecFile(git, message, opts.files);
    } catch (e) {
      if (opts.changed && await hasStagedChange(git, chunks) === false) return { status: 'noop' };
      // The add succeeded but the commit itself failed — worst case, since
      // the working tree is now dirty with staged but uncommitted changes.
      // Callers use this signal to stamp `write_durable: false` on the MCP
      // response so clients know to retry (or reconcile out-of-band).
      return {
        status: 'failed',
        code: 'GIT_COMMIT_FAILED',
        message: `git commit failed: ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    if (!result.commit) {
      // Git records nothing when the paths already match HEAD; simple-git then
      // resolves with no sha. Same benign noop the status probe reports.
      if (opts.changed && await hasStagedChange(git, chunks) === false) return { status: 'noop' };
      // simple-git returned an empty commit field — shouldn't happen after a
      // successful commit, but defend against it so durability tracking is
      // truthful rather than optimistic.
      return {
        status: 'failed',
        code: 'GIT_COMMIT_EMPTY',
        message: 'git commit returned no commit sha',
      };
    }
    return { status: 'committed', sha: commitSha(result.commit) };
  } catch (e) {
    // Defense-in-depth: anything that escapes the inner try/catches above
    // lands here so we never return undefined. Should be unreachable in
    // practice.
    return {
      status: 'failed',
      code: 'GIT_UNKNOWN_ERROR',
      message: e instanceof Error ? e.message : String(e),
    };
  }
}
