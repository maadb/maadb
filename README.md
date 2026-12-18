# MAADb — Markdown As A Database

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/typescript-strict-blue.svg)](tsconfig.json)
[![CI](https://github.com/maadb/maadb/actions/workflows/ci.yml/badge.svg)](https://github.com/maadb/maadb/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@maadb/core.svg)](https://www.npmjs.com/package/@maadb/core)
[![GitHub Release](https://img.shields.io/github/v/release/maadb/maadb?label=release)](https://github.com/maadb/maadb/releases/latest)

> **Markdown is the database. The engine makes it queryable.**

MAADb stores records as markdown files with YAML frontmatter for structured fields and body content for narrative. The engine validates schemas, builds a lookup index, and serves the whole thing to LLM agents over MCP. Your data stays in files you can read, grep, and version-control — not behind an opaque database server.

## Why MAADb

- **Markdown is canonical.** Open any record in any text editor — your data is exactly what's on screen, no translation layer.
- **History policy is explicit.** Choose per-write audit commits, a Git-free feed, zero-write reads, batched commits, or annotated snapshots per project. `maad_history` shows available Git history.
- **LLM-native.** Ships with 49 MCP tools for discovery, read, write, maintenance, and auth. Designed for agent workflows from the start.
- **Host-verifiable writes.** Freeze a schema contract, create only when those expectations still hold, and read an exact document receipt. Ordinary `maad_create` remains.
- **Optional schemas.** Add YAML schemas when you want structure, skip them when you don't. Validation runs on writes, never on old records.
- **The index is a speed layer.** SQLite stores pointers into your markdown files. Delete it and `maad reindex` rebuilds it from the markdown — your data never depends on the index surviving.
- **Safe under concurrent writes.** Clean shutdown, lock recovery, rate limiting, retry-safe operations all built in.
- **Headless and lightweight by design.** No UI, no web server, no admin console — just an engine and an MCP interface. Six production dependencies. The navigator is your text editor, `git`, and the host app you build on top; browsing lives one layer up, not in the engine.

## Where MAADb fits

MAADb works as a context engine for AI agents — a place to hold the information they need to keep working, when that context still needs structure. Records are typed, relationships are queryable through MCP, and the data stays as readable markdown on disk. Common shapes: agent memory, project state, ongoing case files. For high-throughput transactional data or pure semantic retrieval at scale, purpose-built tools serve better.

## Quick example

A record lives as markdown with a schema-validated YAML header:

```markdown
---
doc_id: cas-2026-001
doc_type: case
schema: case.v1
title: Contract Review Dispute
client: cli-acme
status: open
opened_at: 2026-04-01
---

# Contract Review Dispute {#summary}

Dispute over delivery obligations and late change requests.

## Timeline {#timeline}

Initial issue raised on [[date:2026-03-28|March 28, 2026]].

## Parties {#parties}

[[person:Jane Smith|Jane]] representing [[org:Acme Corporation|Acme]].
```

Three addressable layers:

- **Frontmatter** — structured fields, schema-validated on write.
- **Headings** — individually-readable sections via line pointers.
- **Inline annotations** — `[[type:value|label]]` entities extracted and indexed cross-document.

## How it works

```
Markdown files (your data)
  -> YAML registry + schemas (define structure)
  -> Engine (parse, validate, extract, index)
  -> SQLite (pointer-only query index)
  -> MCP server (LLM agent interface)
```

See [docs/framework.md](docs/framework.md) for data doctrine, tier model, and engine design principles.

## Architecture

Runtime layout, client to storage:

```
┌─ Client (agent) ────────────────────────────────────────┐
│  stdio subprocess   or   HTTP/SSE client                │
└────────────────────────┬────────────────────────────────┘
                         │  MCP protocol
┌────────────────────────▼────────────────────────────────┐
│  MCP server (one process per instance)                  │
│    • SessionRegistry  — bind state, effective roles     │
│    • EnginePool       — one engine per bound project    │
│    • TokenStore       — HTTP transport only             │
└────────────────────────┬────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────┐
│  Instance                                               │
│    instance.yaml        — project declarations + roles  │
│    _auth/tokens.yaml    — per-agent tokens (HTTP only)  │
└────────────────────────┬────────────────────────────────┘
                         │  N projects per instance
┌────────────────────────▼────────────────────────────────┐
│  Project (each is a directory)                          │
│    _registry/   Type definitions                        │
│    _schema/     Field schemas per type                  │
│    _backend/    SQLite index (derived, gitignored)      │
│    _import/     Drop zone for raw imports               │
│    _skills/     Agent skill files                       │
│    MAAD.md      Generated agent operating instructions  │
│    <type-dirs>/ Records (paths declared in _registry/)  │
└────────────────────────┬────────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────────┐
│  Engine (per project)                                   │
│    parse → validate → extract → index → history policy  │
└─────────────────────────────────────────────────────────┘
```

**One instance, many projects.** The MCP server is instance-scoped; each bound session gets routed to the engine for its active project. Projects are filesystem-isolated — nothing in project A's engine touches project B.

**One engine, two interfaces.** The engine is the same whether you reach it over stdio (local subprocess, host user is the trust boundary) or HTTP/SSE (per-agent tokens, three-cap role composition).

**Two sources of truth on disk.** Markdown files are canonical — open any record in a text editor and you see exactly what the engine sees. SQLite is a rebuildable pointer index; delete `_backend/` and `maad reindex` rebuilds it from the markdown. A long-lived server can rebuild at boot with `MAAD_BOOT_REINDEX=1`; either way the engine refuses to serve an empty index over existing markdown rather than returning empty results.

## Quick start

### Install

Published on npm as [`@maadb/core`](https://www.npmjs.com/package/@maadb/core). No clone needed.

```bash
# Run directly without installing
npx @maadb/core --help

# Or install globally
npm install -g @maadb/core
maad --help

# Or add as a project dependency
npm install @maadb/core
```

To work on the engine itself, clone and build:

```bash
git clone https://github.com/maadb/maadb.git
cd maadb
npm install && npm run build
```

### Claude Code plugin

Claude Code users can install MAADB as a plugin instead of writing MCP config by hand:

```
/plugin marketplace add maadb/maadb
/plugin install maadb@maadb
```

`maadb` runs the engine locally against a project folder you choose; `maadb-remote` connects to an engine you host. See [plugins/README.md](plugins/README.md).

### Single-project (simplest)

Wire up MCP in your agent (`.mcp.json` in the project directory):

```json
{
  "mcpServers": {
    "maad": {
      "command": "npx",
      "args": [
        "-y", "@maadb/core",
        "--project", "/absolute/path/to/my-project",
        "serve",
        "--role", "admin"
      ]
    }
  }
}
```

(Or use `node /absolute/path/to/maadb/dist/cli.js ...` if running from a checkout.)

Same shape for Claude Desktop (`claude_desktop_config.json`) and OpenClaw. Any MCP-compatible agent works — stdio is the default; HTTP/SSE is available for hosted deployments.

Restart your agent. The agent detects an empty project and enters **Architect mode** to design the schema based on your goal:

> *"Set up a CRM for my law firm."*
> *"Index my research papers for querying."*
> *"Create a persistent memory store for this agent."*

The Architect skill handles type discovery, schema design, registry creation, and deployment. From there, any agent with an MCP connection can read and write records.

### Multi-project (one server, many projects)

When one MCP server should serve more than one project — or when deploying over HTTP — use an **instance config**. `instance.yaml` is a deployment artifact, hand-written once by the operator and updated whenever projects are added, removed, or have their role ceilings changed. No CLI scaffolder exists yet.

Write `instance.yaml`:

```yaml
name: my-instance
projects:
  - name: alpha
    path: /absolute/path/to/alpha
    role: admin                    # role ceiling for this project
    description: Primary project
  - name: beta
    path: ./beta                   # relative paths resolve against this file's directory
    role: reader
```

**Fields:**
- `name` (required) — instance label for logs/diagnostics
- `projects[]` (required, ≥1):
  - `name` — slug `[a-z][a-z0-9_-]*`, unique within the instance. This is the **bind key** agents pass to `maad_use_project(s)`.
  - `path` — absolute, or relative to the yaml file's directory.
  - `role` — `reader | writer | admin` (default `reader`). This is the project's **role ceiling** — the server-assigned maximum. No session can exceed it.
  - `description` — optional, surfaces in `maad_projects`.
  - `history_mode` — optional explicit history policy: `audit | feed | read | batch | snapshot`.
  - `history_options` — optional `max_writes` / `max_delay_ms` thresholds for `batch` and `snapshot`.

Startup validates the file and fails fast on any error.

See [History modes](docs/history-modes.md) for configuration precedence, flush and recovery semantics, health fields, and safe migration from inferred legacy behavior.

Serve:

```bash
node dist/cli.js --instance /path/to/instance.yaml serve
```

`--project` and `--instance` are mutually exclusive. `serve` with neither flag errors.

**Declaring new projects:** add another entry to `projects[]` and reload the server (`SIGHUP` / `systemctl reload maad` / `docker compose kill -s SIGHUP maad`). Projects not declared in `instance.yaml` are unreachable through MCP.

**Registering projects at runtime:** a host that creates projects calls `maad_register_project { name, role, historyMode, path?, description?, historyOptions? }` instead of editing `instance.yaml`. The engine creates the folder inside the `instance.yaml` folder (`path` defaults to `name`; absolute paths, `..`, symlink escapes and overlaps with another project or the engine install folder are refused), creates `_schema/` and `_registry/`, runs `git init` with one `.gitignore` commit when `historyMode` is `audit`, `batch` or `snapshot`, appends the entry with an explicit `history_mode` (comments and layout are kept), writes the file atomically and reloads. A repeat call with the same `role` and `historyMode` (and `path`, when passed) returns `registered: false`; a different value for an existing name fails with `PROJECT_ALREADY_REGISTERED`, since changing a project still needs an edit and a restart. Registrations in one server run one at a time. Requires admin on every bound project and, over HTTP, a token with an admin `*` grant.

**Recovering a false-empty index:** in multi-project instance mode, `maad_reindex` is the only MCP tool allowed to initialize a project whose registered paths contain Markdown while its index is empty. Every other tool continues to fail with `INDEX_EMPTY` until recovery succeeds. Single-project servers still recover with `MAAD_BOOT_REINDEX=1` or the CLI. For instance fleets, run `maad reindex --project <absolute-path-exactly-as-declared-in-instance.yaml>` in the same filesystem namespace as the server. Do not rely on a relative path (it resolves from the CLI working directory), an inherited `MAAD_PROJECT`, or a host path that differs from the container mount view.

### Session binding

Before any data-tool call, a session must bind to a project via an instance-level tool (always visible pre-bind):

| Tool | Effect |
|---|---|
| `maad_projects` | Lists declared projects — discover bind keys |
| `maad_use_project <name> [as=<role>]` | **Single mode** — `project=` auto-defaults on every subsequent call |
| `maad_use_projects [names...] [as=<role>]` | **Multi mode** — every subsequent call must pass `project=<name>` |
| `maad_current_session` | Inspect bind state |

**Binding is monotonic and terminal.** `maad_use_project(s)` is one-shot:
- Second call (including re-binding to the same project) returns `SESSION_ALREADY_BOUND`.
- You cannot escalate single → multi mid-session.
- Rebinding requires disconnect + reconnect.

Default to multi mode unless you are certain the session touches exactly one project.

### How roles are assigned

Roles are **server-assigned ceilings**. An agent never sets its own role — it can only accept a downgrade via `as=<role>` at bind time.

- **`instance.yaml` per-project `role:`** — set by the operator. This is the absolute ceiling for the project. Cannot be exceeded by any path.
- **`_auth/tokens.yaml` token caps** (HTTP only) — set by admin at token issuance. Per-token global role + per-project caps. Tokens are immutable; capability changes require revoke + reissue.
- **`as=<role>` at bind time** — agent-controlled, **downgrade only**. `as=admin` when the ceiling is `reader` fails `ROLE_UPGRADE_DENIED`.

**Effective role composition:**
- stdio: `min(project ceiling, as= requested)`
- HTTP: `min(project ceiling, token cap, as= requested)` — three-cap min rule, enforced on every tool call.

### Isolation & escalation

- `_auth/tokens.yaml` is a filesystem-only artifact. No MCP tool can read or modify it. `instance.yaml` is changed by MCP only through `maad_register_project`, which can add a project but never change or remove one, and requires a token with an admin `*` grant.
- Admin-tier MCP tools (`maad_issue_token`, `maad_revoke_token`, `maad_rotate_token`) require admin on **every** bound project. Reader/writer sessions cannot reach them.
- An admin session cannot issue a token that exceeds the instance project ceiling.
- Token records are append-only with revocation — never upgraded in place.
- Under stdio, the host machine's filesystem permissions are the trust boundary (role enforcement is advisory). Under HTTP, the token registry is the trust boundary.

### Error taxonomy

| Code | When |
|---|---|
| `SESSION_UNBOUND` | data-tool call before any `maad_use_project(s)` |
| `SESSION_ALREADY_BOUND` | second `maad_use_project(s)` in the same session |
| `PROJECT_REQUIRED` | multi mode call missing `project=` |
| `PROJECT_NOT_WHITELISTED` | multi mode `project=` outside the whitelist |
| `PROJECT_UNKNOWN` | name not in `instance.yaml` |
| `INSUFFICIENT_ROLE` | tool requires higher role than session's effective role |
| `ROLE_UPGRADE_DENIED` | `as=` requests higher role than ceiling |
| `INSTANCE_CONFIG_INVALID` | startup-only; server refuses to start |
| `TOKEN_ROLE_ABOVE_GLOBAL` | token issuance: per-project role exceeds global |
| `TOKEN_PROJECT_FORBIDDEN` | token presented for a project outside its allowlist |

## Remote / hosted deployment

MAADb serves over HTTP/SSE for multi-session hosted deployments. One process handles many concurrent client sessions with per-agent token auth at the handshake, concurrent reads, polling delta ([`maad_changes_since`](docs/change-feed.md)), live push notifications, and an unauthenticated `/healthz` liveness probe. TLS terminated upstream at a reverse proxy.

Generate a token from the CLI (plaintext printed ONCE; server stores only the SHA-256 hash):

```bash
node dist/cli.js --instance /path/to/instance.yaml auth issue-token \
  --role=admin --name='primary-gateway' --projects='*' --agent=gateway-agent
# → maad_pat_<32hex> on stdout
```

Clients present that plaintext as `Authorization: Bearer <token>` on every HTTP request. Start the server:

```bash
node dist/cli.js --instance /path/to/instance.yaml serve \
  --transport http --http-host 127.0.0.1 --http-port 7733
```

HTTP sessions retain their MCP tool registry until they close. To keep clients
that create a fresh session per call from exhausting the process heap, MAADb
retains at most 128 sessions by default and evicts the least recently active
session when the limit is reached. Tune the bound with `MAAD_SESSION_MAX` or
`--session-max`; evicted session IDs receive `SESSION_NOT_FOUND` and must
initialize again.

**Sessions are bound to the token that opened them.** At `initialize`, a session
records the identity of the authenticated bearer. Every later request on that
session — POST, GET-SSE, DELETE — must present the same token. A request that
authenticates as a different principal is answered exactly as an unknown session
is: `404 SESSION_NOT_FOUND`, with no way to tell the two cases apart. A session
ID is routing data, never proof of authorization, and knowing one grants nothing.

**Revoking or rotating a token terminates its sessions immediately.** Revoke,
rotate, config reload, and expiry all tear down every session bound to the
affected token and close its SSE stream. An admin revoking or rotating over MCP
is the one exception: their own session is spared so the in-flight response can
finish writing — which matters for rotation, since that response carries the
replacement token's one-time plaintext. The spared session gains no authority.
Its next request fails per-request authentication, and the sweeper evicts it on
the following tick.

**Reconnect contract.** A client that receives `SESSION_NOT_FOUND` must start a
new session with `initialize`; retrying the same session ID will never succeed,
whatever the cause — eviction, expiry, revocation, or a principal mismatch. After
rotating a token, discard the old session and initialize a fresh one with the new
bearer. A client that previously reused one session across several tokens must now
open one session per token.

**Out-of-process token changes apply without a restart.** The server checks
`tokens.yaml` for changes every 5 seconds (`MAAD_TOKENS_POLL_MS`, or
`--tokens-poll-ms`; `0` disables). A revocation or rotation written by another
process, such as `maad auth revoke-token`, therefore takes effect within one
interval on every platform, including Windows where there is no SIGHUP, and
closes every session bound to the affected token. SIGHUP and
`maad_instance_reload` also reload `tokens.yaml` immediately.

Per the MCP Streamable HTTP spec, `/mcp` validates the `Origin` header as a
DNS-rebinding defense. Requests without an `Origin` header — every normal MCP
client, SDK, or backend service — pass unaffected. A request that presents an
`Origin` is rejected `403 ORIGIN_FORBIDDEN` unless that exact origin is
allowlisted via `MAAD_HTTP_ALLOWED_ORIGINS` (comma-separated) or repeatable
`--http-allowed-origin` flags. The default (empty allowlist) rejects all
browser-originated requests; no wildcards, no implicit localhost. Only
deployments where a web page calls `/mcp` directly need entries — a browser
talking to your app's backend, which then calls MAADb, does not.

Hot-reload tokens + instance config on edits: `sudo systemctl reload maad` (or `docker compose kill -s SIGHUP maad`). Rotate tokens via `maad auth rotate-token --id=tok-<id>`; revoke via `maad auth revoke-token --id=tok-<id>` — both take effect on the next reload or token-file check, and any live session bound to the affected token is closed at that moment. Full auth primitives: [`docs/archive/0.7.0-scoped-auth.md`](docs/archive/0.7.0-scoped-auth.md).

Deployment guides:

- [systemd + nginx (bare metal)](docs/deploy/systemd.md)
- [Docker + traefik](docs/deploy/docker.md)
- [Change feed — polling patterns + cadence](docs/change-feed.md)
- [History modes — Git policy, flush, recovery, and migration](docs/history-modes.md)

Host contracts:

- [Guarded create](docs/guarded-create.md)
- [Exact document receipt](docs/document-receipt.md)
- [Complete contract and receipt delivery](docs/complete-delivery.md)
- [Retrieval scope](docs/retrieval-scope.md)

## Access roles

MCP roles control what tools an agent can use. Ceiling set per project in `instance.yaml`; assignment mechanics and three-cap composition detailed in [How roles are assigned](#how-roles-are-assigned).

| Role | Tools | Use case |
|------|-------|----------|
| `reader` (default) | scan, summary, describe, get, query, search, related, relationship_paths, schema, aggregate, join, verify, find_orphans, changes_since, semantic_search, document_receipt, create_contract, history, audit, subscribe, unsubscribe, instructions (check) | Read-only agents, reporting, analysis |
| `writer` | reader + create, create_guarded, update, validate, bulk_create, bulk_update | Standard agents that read and write records |
| `admin` | writer + delete, reindex, reload, health, flush, instructions (refresh), backup, bulk_delete, delete_where, purge_soft_deleted, repair_where, instance_reload, subscriptions, issue_token, revoke_token, rotate_token, list_tokens, show_token | Project setup, schema changes, maintenance, cleanup, auth |

## Project layout

A MAADb project is a directory. `maad init <dir>` scaffolds the structure:

```
my-project/
  _registry/                      # Type definitions (YAML)
    object_types.yaml
    retired_ids.jsonl             # IDs of deleted records, never issued again — engine-managed, keep it
  _schema/                        # Field schemas per type (YAML)
    case.v1.yaml
  _backend/                       # SQLite index — gitignored, rebuildable
    maad.db
  _import/                        # Drop zone for raw markdown imports
  _skills/                        # Agent skill files (architect, import, graph, corpus, etc.) — engine-managed
  MAAD.md                         # Managed: canonical agent operating instructions (static, stamped)
  CLAUDE.md / AGENTS.md           # Created once at init: thin pointers to MAAD.md, user-owned after
  <type-dirs>/                    # Record files — one directory per type
    cas-2026-001.md
```

**Convention:** `_` prefix = engine-managed (don't hand-edit unless you know what you're doing). Every other directory holds records.

**Managed instructions have a lifecycle.** `MAAD.md` and the `_skills/` guides carry a `maadb:managed` stamp (generator version + content hash). `maad instructions check` classifies each file — `current`, `outdated` (pristine but stale), `modified` (user-edited), `unmanaged` (pre-stamp vintage) — and `maad instructions refresh` (dry-run by default, `--apply` to write, `--force` to also replace modified/unmanaged) updates them as a dedicated git commit. Engine upgrades never rewrite instruction files on their own: boot and reindex only emit an `instructions_outdated` advisory, and `maad_summary` flags staleness. The MCP surface mirrors this via the `maad_instructions` tool (check for any role; refresh is admin-gated).

**Record directories are type-declared, not hardcoded.** Each type in `_registry/object_types.yaml` declares its own `path:` — e.g. `cases/`, `clients/`, `data/cases/`, whatever you prefer. The architect skill picks a layout that fits the data shape.

## MCP tools

All tools return `{ ok: true, data: {...} }` or `{ ok: false, errors: [...] }`. Call `maad_schema <type>` for full field definitions before writing.

**Discover:** `maad_scan`, `maad_summary`, `maad_describe`, `maad_schema`
**Read:** `maad_get`, `maad_query`, `maad_search`, `maad_related`, `maad_relationship_paths`, `maad_aggregate`, `maad_join`, `maad_verify`, `maad_find_orphans`, `maad_changes_since`, `maad_semantic_search`, `maad_document_receipt`, `maad_create_contract`
**Write:** `maad_create`, `maad_create_guarded`, `maad_update`, `maad_bulk_create`, `maad_bulk_update`, `maad_validate`
**Maintain:** `maad_delete`, `maad_reindex`, `maad_reload`, `maad_health`, `maad_flush`, `maad_history`, `maad_audit`, `maad_instructions`
**Backup:** `maad_backup` — annotated git tags as snapshot points.
**Cleanup (admin, confirm-contract governed):** `maad_bulk_delete`, `maad_delete_where`, `maad_repair_where`, `maad_purge_soft_deleted` — destructive ops are dry-run by default; pass `confirm: true` to mutate. `maxRecords` cap default 100 / ceiling 1000.
**Live updates:** `maad_subscribe`, `maad_unsubscribe` — push notifications on durable writes.
**Instance admin:** `maad_instance_reload`, `maad_register_project`, `maad_subscriptions`.
**Auth admin:** `maad_issue_token`, `maad_revoke_token`, `maad_rotate_token`, `maad_list_tokens`, `maad_show_token`.

### Relationship retrieval

- `maad_search` and `maad_semantic_search` find records by indexed content: exact lexical/object matches or optional semantic similarity.
- `maad_related` returns the existing one-hop incoming/outgoing adjacency shape.
- `maad_relationship_paths` performs deterministic, cycle-safe, bounded multi-hop traversal from one record in the currently bound project. It returns document metadata, stable field labels, extraction evidence, path references, missing targets, and explicit truncation metadata. Explicit `ref` edges are the default; inline `mention` edges are opt-in.

The versioned response contract and limits are documented in [Evidence-backed relationship paths](docs/framework.md#evidence-backed-relationship-paths).

In multi-project mode, session tools are always available pre-bind: `maad_projects`, `maad_use_project`, `maad_use_projects`, `maad_current_session`.

### Contracts, receipts, and guarded writes

Hosts that need to freeze write expectations — rather than relying on ordinary `maad_create` — use three tools:

- **`maad_create_contract`** (reader) — observe the complete schema contract, digest, and effective history mode for a type. Save the approved `schemaDigest`; do not silently adopt a new one.
- **`maad_create_guarded`** (writer) — admit a document only when the frozen schema digest, history mode, authorization, and expected content still match.
- **`maad_document_receipt`** (reader) — read one document's exact committed content, canonical digest, and current authorization. Receipts report local Git evidence; consumers must verify intended content.

Large contracts and receipts can be delivered as compact complete pages with a separate response budget. Details: [guarded create](docs/guarded-create.md), [document receipt](docs/document-receipt.md), [complete delivery](docs/complete-delivery.md).

### Semantic retrieval (opt-in)

`maad_semantic_search` adds meaning-based retrieval over record bodies, indexed per block, with a 3-mode dial:

- **`exact`** — lexical BM25 only. Deterministic, touches no model. Best for known-item lookup.
- **`semantic`** — vector KNN over embeddings. Best for free-form / exploratory research.
- **`hybrid`** — both legs fused via Reciprocal Rank Fusion (rank-based, scale-free). Balanced.

The agent selects the mode, and that choice lands in the audit trail — the engine never silently auto-fuses, preserving the determinism contract. Results roll up to documents (best-matching block + snippet); one ranked list out.

Off by default — set `MAAD_SEMANTIC_ENABLE=1`. Embeddings are derived and rebuildable (canonical source stays markdown), generated async-on-write so the deterministic write/commit path is unchanged. The embedding provider is pluggable: inject one from the host, or env-construct (`MAAD_EMBED_PROVIDER=openai`, `MAAD_EMBED_MODEL`, `MAAD_OPENAI_API_KEY`). With no provider, `semantic`/`hybrid` degrade to the lexical leg (flagged in `_meta.degraded`); `exact` always works. After enabling on an existing project, run `maad reindex --embeddings` to build the index. `maad_health.embeddings` reports provider/model/dim, queue depth, embedded vs indexed blocks, and failures.

The vector store is `sqlite-vec` (in the same SQLite file); the lexical leg is FTS5. `exact` needs neither a model nor a key. Scoped lexical requests apply live-document and field filters in SQL before the candidate limit, so older in-scope documents stay eligible. Scoped vector retrieval first takes a bounded global candidate pool, then applies those filters — documents outside that pool can still be missed. See [Retrieval scope](docs/retrieval-scope.md) for candidate budgets, `limitations`, and custom-backend capabilities.

## Agent boot flow

1. Agent reads `MAAD.md` → stable operating instructions
2. Agent runs `maad_summary` → live project snapshot
3. If empty project → reads `_skills/architect-core.md`, enters Architect mode
4. If live but unfamiliar → reads `_skills/corpus-explorer.md` to map the corpus
5. Typed-graph work → `_skills/graph-ontology.md` composes `maad_related`, `maad_relationship_paths`, and `maad_join`
6. Otherwise → MCP tools for normal operations

## Current state

**Current:** v0.26.0 — faster bulk create. Requires Node.js 24.22.1 or later and Git 2.25 or later.

Recent shipped scope:
- **0.26.0** — `maad_bulk_create` writes, indexes and commits each batch at once
- **0.25.2** — Deleted records left out of joins, incomplete ref-chain totals refused, interrupted writes finished on start, clean HTTP shutdown
- **0.25.1** — `maad_subscribe` follows session binding, `cross-spawn` 7.1.2
- **0.25.0** — Negative amounts on write, updates re-check only the amounts they change
- **0.24.0** — Negative and decimal-comma amounts read correctly, `unparsedValues` on numeric filters
- **0.23.0** — `includeTotal: false` on `maad_query`, per-record `expectedVersion` in bulk updates, `maad_register_project`, faster finds and writes, Claude Code plugins
- **0.22.0** — Filters compare by schema type, whole-period date bounds, `filterWarnings`
- **0.21.0** — `maad_aggregate` totals before the limit, truncation and missing-value reporting
- **0.20.0** — Linear write journal, large commits on Windows, faster finds, blob reads and reindexes
- **0.19.1** — Historical snapshots and diffs across committed file moves
- **0.19.0** — `on_finer` precision handling for date fields
- **0.18.7** — Faster audited writes; `--` pathspecs for `git add` and `git commit`
- **0.18.6** — Token changes from another process are kept; create-if-absent writes; zod and other dependency updates
- **0.18.5** — YAML-only frontmatter, token tools limited to the caller's scope, chunked body limit, Node.js 24.22.1
- **0.18.4** — Security dependency updates; out-of-process token revocations apply without a restart
- **0.18.3** — Sequence ID allocation considers all indexed IDs, including soft-deleted records
- **0.18.2** — Fewer unnecessary existing-ID scans on create
- **0.18.1** — List items with commas or brackets round-trip exactly; dependency security updates
- **0.18.0** — Compact complete delivery pages for contracts and receipts
- **0.17.0** — Versioned guarded document creation (`maad_create_guarded`)
- **0.16.0** — Exact document receipts (`maad_document_receipt`)
- **0.15.2** — Scoped search keeps older in-scope evidence; retrieval limitations reported
- **0.15.0** — Managed `_skills/graph-ontology.md` and `_skills/corpus-explorer.md`
- **0.14.0** — Per-project `audit`, `feed`, `read`, `batch`, and `snapshot` history modes

See [Version.md](Version.md) for the full release history. Feature notes for 0.14.0 and 0.15.0 remain in [docs/releases/](docs/releases/).

## Stack

- TypeScript strict, Node.js 24.22.1 or later (current Active LTS)
- 6 production dependencies: `better-sqlite3`, `gray-matter`, `js-yaml`, `simple-git`, `@modelcontextprotocol/sdk`, `pino`. Plus one **optional** dependency `sqlite-vec` (semantic retrieval) — lazily loaded only when `MAAD_SEMANTIC_ENABLE` is on; absent or failed to load ⇒ semantic disabled, engine unaffected
- Vitest suite on every push/PR across Ubuntu and Windows
- MIT license, pre-1.0, actively developed

## License

MIT — see [LICENSE](LICENSE).

## Dependency audit

<!-- dependency-audit:start -->
Last audit: 2026-12-17, release 0.26.0 (`npm audit` on the release lockfile).

| Package | Version | Purpose | Result |
|---|---|---|---|
| `@modelcontextprotocol/sdk` | 1.32.2 | MCP server and transports | no known advisories |
| `better-sqlite3` | 12.11.1 | SQLite index | no known advisories |
| `gray-matter` | 4.0.3 | Frontmatter splitting (YAML engine only) | no known advisories |
| `js-yaml` | 4.3.2 | YAML parsing (core schema) | no known advisories |
| `pino` | 10.4.0 | Structured logging | no known advisories |
| `simple-git` | 4.1.0 | Git history and audit commits | no known advisories |
| `sqlite-vec` (optional) | 0.1.9 | Vector search for semantic retrieval | no known advisories |
| `zod` | 4.6.7 | MCP tool input schemas | no known advisories |

Full tree: 264 packages (161 production, including optional; 103 development). `npm audit`: 0 vulnerabilities in production dependencies, 0 in the full tree.

gray-matter's own js-yaml 3 dependency is replaced with the js-yaml 4 version above through an npm `overrides` entry. 0.25.2 declares zod as a direct dependency; 0.18.6 updated it to 4.6.7, with body-parser 2.4.0, fast-uri 3.1.9 and ip-address 10.7.4, to clear advisories published after 0.18.5. 0.20.0 moves the transitive `@hono/node-server` to 2.1.5 for GHSA-rmxm-3fg6-px4f. 0.23.0 moves the transitive `hono` to 4.13.16 and `@hono/node-server` to 2.1.6 for advisories published after 0.22.0 (GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-3gg2-335m-rxc6, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v, GHSA-qv5m-9pm6-hqp3, GHSA-jpvv-r467-5p4w). 0.25.1 moves the transitive `cross-spawn` to 7.1.2 for GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f. 0.26.0 moves the transitive `semver` to 7.8.6 for GHSA-rfgr-cjwv-66j6 (install-time only, through `better-sqlite3`), and the development-only `vite` to 8.4.4 for GHSA-p4f5-76q4-ffq7.
<!-- dependency-audit:end -->
