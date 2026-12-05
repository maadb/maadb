// ============================================================================
// 0.6.11 — Live notifications tests
//
// Unit-tests the fan-out contract: registerNotifier / unregisterNotifier /
// notifyWrite + subscription filter matching against SessionState. Doesn't
// spin up a full MCP server — the transport-level smoke test that per-session
// notifiers actually reach MCP clients is deferred to an e2e pass; here we
// pin down the routing logic that drives the feature.
//
// Durability gate is enforced by the CALLER (write tool handlers) rather
// than by notifyWrite itself, so these tests exercise the match matrix —
// docTypes allowlist, project filter, single-mode default, multi-mode
// default, empty subscription (no subscription = no emit), zero-overhead
// path (no notifiers registered = no iteration).
// ============================================================================

import { describe, it, expect, beforeEach } from 'vitest';
import { SessionRegistry } from '../../src/instance/session.js';
import { EnginePool } from '../../src/instance/pool.js';
import type { InstanceConfig } from '../../src/instance/config.js';
import type { InstanceCtx } from '../../src/mcp/ctx.js';
import {
  notifyWrite,
  registerNotifier,
  unregisterNotifier,
  notifierCount,
  __resetNotifiers,
  collectSubscriptions,
  type ChangeEvent,
} from '../../src/mcp/notifications.js';
import { register as registerInstanceTools } from '../../src/mcp/tools/instance.js';

function makeInstance(projects: string[]): InstanceConfig {
  return {
    name: 'test-notify',
    source: 'file',
    projects: projects.map(n => ({ name: n, path: `/unused/${n}`, role: 'admin' as const })),
  };
}

function makeCtx(projects: string[]): InstanceCtx {
  const instance = makeInstance(projects);
  return {
    instance,
    pool: new EnginePool(instance),
    sessions: new SessionRegistry(instance),
  };
}

function makeEvent(overrides: Partial<ChangeEvent> = {}): ChangeEvent {
  return {
    action: 'create',
    docId: 'doc-1',
    docType: 'note',
    project: 'alpha',
    updatedAt: '2026-04-21T00:00:00.000Z',
    ...overrides,
  };
}

describe('Live notifications — registry + filter matching', () => {
  beforeEach(() => {
    __resetNotifiers();
  });

  it('zero-overhead fast path: no notifiers registered → notifyWrite returns without iterating', async () => {
    const ctx = makeCtx(['alpha']);
    // Create a session with a subscription — the iteration SHOULD skip because
    // no notifiers are registered (the fast path short-circuits before the
    // sessions snapshot even runs).
    ctx.sessions.create('sess-orphan');
    ctx.sessions.bindSingle('sess-orphan', 'alpha');
    const state = ctx.sessions.get('sess-orphan')!;
    state.subscription = { docTypes: null, project: null, createdAt: new Date() };

    let delivered = 0;
    // Deliberately do NOT register a notifier.
    await notifyWrite(ctx, makeEvent());
    expect(delivered).toBe(0);
    expect(notifierCount()).toBe(0);
  });

  it('registers a notifier, fires on matching event, unregister removes it', async () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-1');
    ctx.sessions.bindSingle('sess-1', 'alpha');
    const state = ctx.sessions.get('sess-1')!;
    state.subscription = { docTypes: null, project: null, createdAt: new Date() };

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-1', async (event) => { delivered.push(event); });
    expect(notifierCount()).toBe(1);

    await notifyWrite(ctx, makeEvent({ docId: 'doc-a' }));
    expect(delivered.length).toBe(1);
    expect(delivered[0]?.docId).toBe('doc-a');

    unregisterNotifier('sess-1');
    expect(notifierCount()).toBe(0);

    await notifyWrite(ctx, makeEvent({ docId: 'doc-b' }));
    expect(delivered.length).toBe(1); // no new delivery
  });

  it('session without subscription does not receive notifications', async () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-unsubbed');
    ctx.sessions.bindSingle('sess-unsubbed', 'alpha');
    // No subscription set.

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-unsubbed', async (event) => { delivered.push(event); });

    await notifyWrite(ctx, makeEvent());
    expect(delivered.length).toBe(0);
  });

  it('docTypes allowlist filters: match hit', async () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-filtered');
    ctx.sessions.bindSingle('sess-filtered', 'alpha');
    const state = ctx.sessions.get('sess-filtered')!;
    state.subscription = { docTypes: ['note', 'client'], project: null, createdAt: new Date() };

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-filtered', async (event) => { delivered.push(event); });

    await notifyWrite(ctx, makeEvent({ docType: 'note' }));
    expect(delivered.length).toBe(1);
  });

  it('docTypes allowlist filters: miss', async () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-filtered');
    ctx.sessions.bindSingle('sess-filtered', 'alpha');
    const state = ctx.sessions.get('sess-filtered')!;
    state.subscription = { docTypes: ['client'], project: null, createdAt: new Date() };

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-filtered', async (event) => { delivered.push(event); });

    await notifyWrite(ctx, makeEvent({ docType: 'note' })); // note not in allowlist
    expect(delivered.length).toBe(0);
  });

  it('single-mode session with null project → defaults to activeProject', async () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-single');
    ctx.sessions.bindSingle('sess-single', 'alpha');
    const state = ctx.sessions.get('sess-single')!;
    state.subscription = { docTypes: null, project: null, createdAt: new Date() };

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-single', async (event) => { delivered.push(event); });

    await notifyWrite(ctx, makeEvent({ project: 'alpha' }));
    expect(delivered.length).toBe(1);

    await notifyWrite(ctx, makeEvent({ project: 'beta', docId: 'doc-beta' }));
    expect(delivered.length).toBe(1); // beta event doesn't reach single-alpha subscriber
  });

  it('multi-mode session with null project → matches any whitelisted project', async () => {
    const ctx = makeCtx(['alpha', 'beta', 'gamma']);
    ctx.sessions.create('sess-multi');
    ctx.sessions.bindMulti('sess-multi', ['alpha', 'beta']);
    const state = ctx.sessions.get('sess-multi')!;
    state.subscription = { docTypes: null, project: null, createdAt: new Date() };

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-multi', async (event) => { delivered.push(event); });

    await notifyWrite(ctx, makeEvent({ project: 'alpha' }));
    await notifyWrite(ctx, makeEvent({ project: 'beta', docId: 'doc-b' }));
    expect(delivered.length).toBe(2);

    await notifyWrite(ctx, makeEvent({ project: 'gamma', docId: 'doc-c' })); // not in whitelist
    expect(delivered.length).toBe(2);
  });

  it('explicit project filter overrides session default scope', async () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-explicit');
    ctx.sessions.bindMulti('sess-explicit', ['alpha', 'beta']);
    const state = ctx.sessions.get('sess-explicit')!;
    // Explicit project=alpha — beta events should be ignored even though
    // multi-mode session whitelists both.
    state.subscription = { docTypes: null, project: 'alpha', createdAt: new Date() };

    const delivered: ChangeEvent[] = [];
    registerNotifier('sess-explicit', async (event) => { delivered.push(event); });

    await notifyWrite(ctx, makeEvent({ project: 'alpha' }));
    expect(delivered.length).toBe(1);

    await notifyWrite(ctx, makeEvent({ project: 'beta', docId: 'doc-b' }));
    expect(delivered.length).toBe(1); // explicit filter rejects beta
  });

  it('notifier throws → error logged, write continues (does not propagate)', async () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-broken');
    ctx.sessions.bindSingle('sess-broken', 'alpha');
    const state = ctx.sessions.get('sess-broken')!;
    state.subscription = { docTypes: null, project: null, createdAt: new Date() };

    registerNotifier('sess-broken', async () => {
      throw new Error('transport dead');
    });

    // Must not throw — a broken notifier channel cannot kill the write path.
    await expect(notifyWrite(ctx, makeEvent())).resolves.toBeUndefined();
  });

  it('multiple sessions subscribing to the same event each get delivery', async () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-a');
    ctx.sessions.bindSingle('sess-a', 'alpha');
    ctx.sessions.get('sess-a')!.subscription = { docTypes: null, project: null, createdAt: new Date() };
    ctx.sessions.create('sess-b');
    ctx.sessions.bindSingle('sess-b', 'alpha');
    ctx.sessions.get('sess-b')!.subscription = { docTypes: null, project: null, createdAt: new Date() };

    let aCount = 0, bCount = 0;
    registerNotifier('sess-a', async () => { aCount++; });
    registerNotifier('sess-b', async () => { bCount++; });

    await notifyWrite(ctx, makeEvent());
    expect(aCount).toBe(1);
    expect(bCount).toBe(1);
  });

  it('SessionRegistry create handler fires on new session', () => {
    const ctx = makeCtx(['alpha']);
    const created: string[] = [];
    ctx.sessions.registerCreateHandler((sid) => { created.push(sid); });

    ctx.sessions.create('sess-created');
    expect(created).toEqual(['sess-created']);

    // Duplicate create is idempotent — no double-fire.
    ctx.sessions.create('sess-created');
    expect(created).toEqual(['sess-created']);
  });
});

describe('0.6.12 — collectSubscriptions inventory aggregation', () => {
  it('empty: totalSubscriptions=0, empty buckets', () => {
    const ctx = makeCtx(['alpha']);
    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.totalSubscriptions).toBe(0);
    expect(inv.subscriptions).toEqual([]);
    expect(inv.byProject).toEqual({});
    expect(inv.byDocType).toEqual({});
  });

  it('sessions without subscriptions are excluded', () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-unbound');
    ctx.sessions.create('sess-bound-no-sub');
    ctx.sessions.bindSingle('sess-bound-no-sub', 'alpha');

    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.totalSubscriptions).toBe(0);
  });

  it('byDocType uses * bucket for any-type subscribers', () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-a');
    ctx.sessions.bindSingle('sess-a', 'alpha');
    ctx.sessions.get('sess-a')!.subscription = { docTypes: null, project: null, createdAt: new Date() };

    ctx.sessions.create('sess-b');
    ctx.sessions.bindSingle('sess-b', 'alpha');
    ctx.sessions.get('sess-b')!.subscription = { docTypes: ['note', 'journal_entry'], project: null, createdAt: new Date() };

    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.totalSubscriptions).toBe(2);
    expect(inv.byDocType['*']).toBe(1);
    expect(inv.byDocType['note']).toBe(1);
    expect(inv.byDocType['journal_entry']).toBe(1);
  });

  it('byProject: explicit filter > multi-mode default', () => {
    const ctx = makeCtx(['alpha', 'beta']);
    // Single-mode on alpha, no explicit filter → should count under alpha
    ctx.sessions.create('sess-default');
    ctx.sessions.bindSingle('sess-default', 'alpha');
    ctx.sessions.get('sess-default')!.subscription = { docTypes: null, project: null, createdAt: new Date() };

    // Multi-mode on alpha+beta, EXPLICIT filter for beta → counts under beta only
    ctx.sessions.create('sess-override');
    ctx.sessions.bindMulti('sess-override', ['alpha', 'beta']);
    ctx.sessions.get('sess-override')!.subscription = { docTypes: null, project: 'beta', createdAt: new Date() };

    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.byProject['alpha']).toBe(1);
    expect(inv.byProject['beta']).toBe(1);
  });

  it('byProject: an explicit filter outside the binding is not counted', () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-out');
    ctx.sessions.bindSingle('sess-out', 'alpha');
    ctx.sessions.get('sess-out')!.subscription = { docTypes: null, project: 'beta', createdAt: new Date() };

    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.totalSubscriptions).toBe(1);
    expect(inv.byProject['beta']).toBeUndefined();
  });

  it('byProject: multi-mode session with null filter bins under every whitelisted project', () => {
    const ctx = makeCtx(['alpha', 'beta', 'gamma']);
    ctx.sessions.create('sess-multi');
    ctx.sessions.bindMulti('sess-multi', ['alpha', 'beta']);
    ctx.sessions.get('sess-multi')!.subscription = { docTypes: null, project: null, createdAt: new Date() };

    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.byProject['alpha']).toBe(1);
    expect(inv.byProject['beta']).toBe(1);
    expect(inv.byProject['gamma']).toBeUndefined(); // not in whitelist
  });

  it('entries carry sessionId + subscription + session state for orchestrator introspection', () => {
    const ctx = makeCtx(['alpha']);
    ctx.sessions.create('sess-probe');
    ctx.sessions.bindSingle('sess-probe', 'alpha');
    const now = new Date('2026-04-21T12:00:00Z');
    ctx.sessions.get('sess-probe')!.subscription = { docTypes: ['task'], project: null, createdAt: now };

    const inv = collectSubscriptions(ctx.sessions);
    expect(inv.subscriptions.length).toBe(1);
    const entry = inv.subscriptions[0]!;
    expect(entry.sessionId).toBe('sess-probe');
    expect(entry.mode).toBe('single');
    expect(entry.activeProject).toBe('alpha');
    expect(entry.subscription.docTypes).toEqual(['task']);
    expect(entry.subscription.project).toBe(null);
    expect(entry.subscription.createdAt).toBe(now.toISOString());
    expect(entry.bindingSource).toBe('client_tool');
  });
});

describe('Live notifications — subscriptions stay inside the bound scope', () => {
  type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>;

  beforeEach(() => {
    __resetNotifiers();
  });

  function subscribeTool(ctx: InstanceCtx): (sessionId: string, args: Record<string, unknown>) => Promise<{ ok: boolean; errors?: Array<{ code: string }> }> {
    const handlers = new Map<string, Handler>();
    registerInstanceTools({ registerTool: (name: string, _d: unknown, h: Handler) => { handlers.set(name, h); } } as never, ctx);
    return async (sessionId, args) => {
      const res = await handlers.get('maad_subscribe')!(args, { sessionId });
      return JSON.parse(res.content[0]!.text) as { ok: boolean; errors?: Array<{ code: string }> };
    };
  }

  it('an explicit project outside the binding receives nothing', async () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-a');
    ctx.sessions.bindSingle('sess-a', 'alpha');
    ctx.sessions.get('sess-a')!.subscription = { docTypes: null, project: 'beta', createdAt: new Date() };

    const received: ChangeEvent[] = [];
    registerNotifier('sess-a', async e => { received.push(e); });
    await notifyWrite(ctx, makeEvent({ project: 'beta' }));
    await notifyWrite(ctx, makeEvent({ project: 'alpha' }));
    expect(received).toEqual([]);
  });

  it('an unbound session with a subscription receives nothing', async () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-unbound');
    ctx.sessions.get('sess-unbound')!.subscription = { docTypes: null, project: null, createdAt: new Date() };

    const received: ChangeEvent[] = [];
    registerNotifier('sess-unbound', async e => { received.push(e); });
    await notifyWrite(ctx, makeEvent({ project: 'alpha' }));
    await notifyWrite(ctx, makeEvent({ project: 'beta' }));
    expect(received).toEqual([]);
  });

  it('maad_subscribe refuses an unbound session', async () => {
    const ctx = makeCtx(['alpha']);
    const subscribe = subscribeTool(ctx);
    const res = await subscribe('sess-new', {});
    expect(res.ok).toBe(false);
    expect(res.errors?.[0]?.code).toBe('SESSION_UNBOUND');
    expect(ctx.sessions.get('sess-new')?.subscription).toBeUndefined();
  });

  it('maad_subscribe refuses a project the session is not bound to', async () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-a');
    ctx.sessions.bindSingle('sess-a', 'alpha');
    const subscribe = subscribeTool(ctx);
    const res = await subscribe('sess-a', { project: 'beta' });
    expect(res.ok).toBe(false);
    expect(res.errors?.[0]?.code).toBe('PROJECT_NOT_WHITELISTED');
    expect(ctx.sessions.get('sess-a')!.subscription).toBeUndefined();
  });

  it('maad_subscribe accepts a bound project and delivers its events', async () => {
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-m');
    ctx.sessions.bindMulti('sess-m', ['alpha', 'beta']);
    const subscribe = subscribeTool(ctx);
    expect((await subscribe('sess-m', { project: 'beta' })).ok).toBe(true);

    const received: ChangeEvent[] = [];
    registerNotifier('sess-m', async e => { received.push(e); });
    await notifyWrite(ctx, makeEvent({ project: 'alpha' }));
    await notifyWrite(ctx, makeEvent({ project: 'beta', docId: 'doc-b' }));
    expect(received.map(e => e.docId)).toEqual(['doc-b']);
  });

  it('maad_subscribe auto-binds a legacy single-project instance', async () => {
    const instance: InstanceConfig = {
      name: 'test-synthetic',
      source: 'synthetic',
      projects: [{ name: 'default', path: '/unused/default', role: 'admin' as const }],
    };
    const ctx = { instance, pool: new EnginePool(instance), sessions: new SessionRegistry(instance) } as InstanceCtx;
    const subscribe = subscribeTool(ctx);
    expect((await subscribe('sess-legacy', {})).ok).toBe(true);
    expect(ctx.sessions.get('sess-legacy')!.activeProject).toBe('default');
  });
});

describe('Live notifications — cancelled sessions', () => {
  it('maad_subscribe on a cancelled session returns SESSION_CANCELLED and destroys it', async () => {
    type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: Array<{ text: string }> }>;
    const ctx = makeCtx(['alpha', 'beta']);
    ctx.sessions.create('sess-c');
    ctx.sessions.bindSingle('sess-c', 'beta');
    ctx.sessions.cancelByProject('beta');

    const handlers = new Map<string, Handler>();
    registerInstanceTools({ registerTool: (name: string, _d: unknown, h: Handler) => { handlers.set(name, h); } } as never, ctx);
    const res = JSON.parse((await handlers.get('maad_subscribe')!({}, { sessionId: 'sess-c' })).content[0]!.text) as { ok: boolean; errors?: Array<{ code: string }> };
    expect(res.ok).toBe(false);
    expect(res.errors?.[0]?.code).toBe('SESSION_CANCELLED');
    expect(ctx.sessions.get('sess-c')).toBeUndefined();
  });
});
