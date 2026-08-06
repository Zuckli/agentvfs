import type { AccessDecision, AccessPolicy, AccessPolicyInput } from './types.js';

export class DefaultAccessPolicy implements AccessPolicy {
  check(input: AccessPolicyInput): AccessDecision {
    if (!input.ctx.workspaceId || !input.ctx.principal.id) {
      return {
        allowed: false,
        reason: 'Missing workspaceId or principal identity in AccessContext.',
      };
    }
    return { allowed: true };
  }
}

/**
 * Compose multiple access policies with monotonic deny-overrides semantics:
 * all policies must allow the operation for it to proceed.
 */
export function composeAccessPolicies(...policies: readonly AccessPolicy[]): AccessPolicy {
  return {
    async check(input: AccessPolicyInput): Promise<AccessDecision> {
      for (const policy of policies) {
        const decision = await policy.check(input);
        if (!decision.allowed) return decision;
      }
      return { allowed: true };
    },
  };
}
