/**
 * Pure authorisation helpers (Phase 2).
 * Kept free of Express/Mongoose so the security rules are unit-testable
 * without a live database, and so core-service stays readable.
 */
import { timingSafeEqual } from 'node:crypto';

/** Constant-time string compare; false for missing/unequal-length inputs. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || b.length === 0) {
    return false;
  }
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Role for a NEW account. Registration always defaults to 'user';
 * 'coach' is granted only when the caller presents the server-side
 * COACH_INVITE_CODE. The identifier itself (e.g. containing "coach")
 * must never influence the role — that was the Phase 2 vulnerability.
 */
export function resolveRegistrationRole({ coachInviteCode, expectedInviteCode } = {}) {
  return safeEqual(coachInviteCode, expectedInviteCode) ? 'coach' : 'user';
}

/** True only for an active assignment linking exactly this coach+client. */
export function canCoachAccessClient(assignment, coachId, clientId) {
  if (!assignment || assignment.status !== 'active') return false;
  return String(assignment.coachId) === String(coachId)
    && String(assignment.clientId) === String(clientId);
}

/**
 * Metric-log lifecycle. Only a pending log can be decided; verified and
 * rejected are terminal so a chart can never silently change history.
 */
const LOG_TRANSITIONS = {
  pending: ['verified', 'rejected'],
  verified: [],
  rejected: [],
};

export function canTransitionLog(from, to) {
  return (LOG_TRANSITIONS[from] || []).includes(to);
}

/**
 * Initial status: a coach logging for an assigned client is the verifier,
 * so the entry starts verified. A user submitting their own log starts
 * pending until their coach reviews it.
 */
export function initialLogStatus(submittedByRole) {
  return submittedByRole === 'coach' ? 'verified' : 'pending';
}

/** Guest demo accounts are read-only and never reach real data. */
export function isReadOnlyRole(role) {
  return role === 'guest';
}
