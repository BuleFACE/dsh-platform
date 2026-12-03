import { describe, expect, it } from 'vitest';
import { buildNatsSubject, validateOrgEvent } from './validation.js';
import type { OrgEvent } from './org-event.js';

const validBase = {
  event_id: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  type: 'business.project-risk',
  org_id: 'org-a',
  domain: 'business',
  subject_ref: 'task:tsk_xxx',
  occurred_at: '2026-11-30T00:00:00.000Z',
  principal: { type: 'user', id: 'user-1' },
};

function reasonOf(input: unknown): string {
  const result = validateOrgEvent(input);
  if (result.ok) throw new Error('expected validation to fail');
  return result.reason;
}

describe('org-event envelope validation', () => {
  it('accepts a minimal valid envelope without optional fields', () => {
    const result = validateOrgEvent(validBase);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.event_id).toBe(validBase.event_id);
    expect(result.value.idempotency_key).toBeUndefined();
    expect(result.value.causation_id).toBeUndefined();
  });

  it('accepts an envelope with idempotency_key and causation_id', () => {
    const input = {
      ...validBase,
      idempotency_key: 'idem-1',
      causation_id: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
    };
    const result = validateOrgEvent(input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.idempotency_key).toBe('idem-1');
    expect(result.value.causation_id).toBe('01ARZ3NDEKTSV4RRFFQ69G5FAW');
  });

  it('rejects an empty event_id', () => {
    expect(reasonOf({ ...validBase, event_id: '' })).toBe('empty_field');
  });

  it('rejects an empty org_id', () => {
    expect(reasonOf({ ...validBase, org_id: '   ' })).toBe('empty_field');
  });

  it('rejects an empty type', () => {
    expect(reasonOf({ ...validBase, type: '' })).toBe('empty_field');
  });

  it('rejects an empty subject_ref', () => {
    expect(reasonOf({ ...validBase, subject_ref: '' })).toBe('empty_field');
  });

  it('rejects an empty occurred_at', () => {
    expect(reasonOf({ ...validBase, occurred_at: '' })).toBe('empty_field');
  });

  it('rejects an empty principal.id', () => {
    expect(reasonOf({ ...validBase, principal: { type: 'user', id: '' } })).toBe('empty_field');
  });

  it('rejects an unknown domain', () => {
    expect(reasonOf({ ...validBase, domain: 'marketing', type: 'marketing.campaign' })).toBe('unknown_domain');
  });

  it('rejects a type that does not match <domain>.<name>', () => {
    expect(reasonOf({ ...validBase, type: 'project-risk' })).toBe('bad_type');
  });

  it('rejects a type whose prefix does not match domain', () => {
    expect(reasonOf({ ...validBase, domain: 'org', type: 'task.created' })).toBe('domain_type_mismatch');
  });

  it('rejects an org_id containing a dot', () => {
    expect(reasonOf({ ...validBase, org_id: 'org.a' })).toBe('bad_org_id');
  });

  it('rejects an org_id containing whitespace', () => {
    expect(reasonOf({ ...validBase, org_id: 'org a' })).toBe('bad_org_id');
  });

  it('rejects a non-ULID event_id', () => {
    expect(reasonOf({ ...validBase, event_id: 'not-a-ulid' })).toBe('bad_ulid');
  });

  it('rejects a timestamp that is not an ISO8601 string', () => {
    expect(reasonOf({ ...validBase, occurred_at: '2026/11/30 00:00:00' })).toBe('bad_time');
  });

  it('rejects an unknown principal type', () => {
    expect(reasonOf({ ...validBase, principal: { type: 'bot', id: 'bot-1' } })).toBe('unknown_principal_type');
  });

  it('rejects a subject_ref containing whitespace', () => {
    expect(reasonOf({ ...validBase, subject_ref: 'task: tsk_xxx' })).toBe('bad_subject_ref');
  });

  it('derives a NATS subject without repeating the domain prefix', () => {
    const cases: Array<[string, string, string, string]> = [
      ['business', 'business.project-risk', 'org-a', 'dsh.org.org-a.business.project-risk'],
      ['org', 'org.morning', 'org-a', 'dsh.org.org-a.org.morning'],
      ['task', 'task.created', 'team-b', 'dsh.org.team-b.task.created'],
    ];
    for (const [domain, type, orgId, expected] of cases) {
      const input = { ...validBase, domain, type, org_id: orgId };
      const result = validateOrgEvent(input);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(buildNatsSubject(result.value)).toBe(expected);
    }
  });

  it('throws when buildNatsSubject receives an invalid event', () => {
    expect(() => buildNatsSubject({ org_id: '', type: '' } as unknown as OrgEvent)).toThrow(TypeError);
  });
});
