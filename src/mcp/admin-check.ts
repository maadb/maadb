// Role checks for tools that run outside withEngine, which has its own.

import { maadError } from '../errors.js';
import { tokenRoleOn } from '../auth/scope.js';
import type { SessionState } from '../instance/session.js';
import type { InstanceCtx } from './ctx.js';
import { errorResponse } from './response.js';
import { roleSatisfies } from './roles.js';

type ErrorResponse = ReturnType<typeof errorResponse>;

/** Whether the session may act on the whole instance: no token, or an admin "*" grant. */
export function reachesWholeInstance(state: Pick<SessionState, 'token'>): boolean {
  return state.token === undefined || tokenRoleOn(state.token, '*') === 'admin';
}

/**
 * Requires a live binding with admin on every bound project. `wholeInstance`
 * also requires a token, when there is one, to hold an admin "*" grant.
 * Returns the error to send, or null when the session may proceed.
 */
export function requireSessionAdmin(
  ctx: InstanceCtx,
  sessionId: string,
  tool: string,
  opts: { wholeInstance: boolean },
): ErrorResponse | null {
  const state = ctx.sessions.get(sessionId);
  if (!state || state.mode === null) {
    return errorResponse([maadError('SESSION_UNBOUND',
      `Session is not bound to any project. Call maad_use_project(s) before ${tool}.`)]);
  }
  if (state.cancelled) {
    ctx.sessions.destroy(sessionId);
    return errorResponse([maadError('SESSION_CANCELLED',
      'Session was cancelled because its bound project was removed by an instance reload. Reconnect to continue.')]);
  }
  if (state.effectiveRoles.size === 0) {
    return errorResponse([maadError('INSUFFICIENT_ROLE', `${tool} requires admin; the session has no bound projects.`)]);
  }
  for (const [projectName, role] of state.effectiveRoles) {
    if (!roleSatisfies(role, 'admin')) {
      return errorResponse([maadError('INSUFFICIENT_ROLE',
        `${tool} requires admin on every project in the session binding; session has "${role}" on "${projectName}".`)]);
    }
  }
  if (opts.wholeInstance && !reachesWholeInstance(state)) {
    return errorResponse([maadError('INSUFFICIENT_ROLE',
      `${tool} requires a token with an admin "*" project grant.`)]);
  }
  return null;
}
