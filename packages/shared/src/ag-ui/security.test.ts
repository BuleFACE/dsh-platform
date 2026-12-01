import { describe, expect, it } from 'vitest';
import type { CanonicalEventEnvelope } from '../events/types.js';
import {
  authorizeProjection,
  isSecretKey,
  redactAgUiText,
  sanitizeAgUiPayload,
  sanitizeToolArguments,
  sanitizeToolResult,
} from './security.js';
import { agUiViewer, canonicalEvent } from './fixtures.js';
import { AgUiProjectionError, type AgUiProjectionOptions } from './types.js';

function denialReason(
  event: CanonicalEventEnvelope,
  options: AgUiProjectionOptions = agUiViewer,
): string {
  const result = authorizeProjection(event, options);
  return result.allowed ? 'allowed' : result.reason;
}

describe('AG-UI projection security', () => {
  it('redacts secret-like text, tokens and prompt material', () => {
    const clean = redactAgUiText(
      'Authorization: Bearer abcdefghijklmnop token=abc password=hidden sk-supersecretkey123 systemPrompt=do-not-leak',
    );
    expect(clean).not.toContain('abcdefghijklmnop');
    expect(clean).not.toContain('hidden');
    expect(clean).not.toContain('sk-supersecretkey123');
    expect(clean).not.toContain('do-not-leak');
    expect(clean).toContain('[REDACTED]');
  });

  it('recursively redacts payload keys and breaks cycles', () => {
    const payload = {
      password: 'p',
      token: 'abc',
      nested: {
        apiKey: 'sk-super-secret',
        systemPrompt: 'you are a hidden instruction',
        visible: 'ok',
      },
      list: [{ authorization: 'Bearer abcdefghijklmnop', ok: true }],
    };
    const clean = sanitizeAgUiPayload(payload) as {
      password: string;
      token: string;
      nested: { apiKey: string; systemPrompt: string; visible: string };
      list: { authorization: string; ok: boolean }[];
    };
    expect(clean.password).toBe('[REDACTED]');
    expect(clean.token).toBe('[REDACTED]');
    expect(clean.nested.apiKey).toBe('[REDACTED]');
    expect(clean.nested.systemPrompt).toBe('[REDACTED]');
    expect(clean.nested.visible).toBe('ok');
    expect(clean.list[0]?.authorization).toBe('[REDACTED]');
    expect(clean.list[0]?.ok).toBe(true);
    expect(JSON.stringify(clean)).not.toContain('hidden instruction');
    expect(JSON.stringify(clean)).not.toContain('sk-super-secret');

    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    const sanitizedCircular = sanitizeAgUiPayload(circular) as { self: string };
    expect(sanitizedCircular.self).toBe('[REDACTED:CIRCULAR]');
  });

  it('applies a default-deny tool argument allowlist', () => {
    const denied = sanitizeToolArguments('read_file', { path: '/tmp/a' });
    expect(denied.arguments).toEqual({});
    expect(denied.omittedKeys).toEqual(['path']);

    const allowed = sanitizeToolArguments(
      'read_file',
      { path: '/tmp/a', query: 'q', token: 'secret-value', hidden: 'x' },
      { defaultAllowedArgumentKeys: ['path', 'query', 'token'] },
    );
    expect(allowed.arguments).toEqual({ path: '/tmp/a', query: 'q', token: '[REDACTED]' });
    expect(allowed.redactedKeys).toEqual(['token']);
    expect(allowed.omittedKeys).toEqual(['hidden']);
    expect(JSON.stringify(allowed.arguments)).not.toContain('secret-value');
  });

  it('rejects malformed or oversized tool arguments instead of leaking a partial object', () => {
    expect(() => sanitizeToolArguments('read_file', ['not', 'an', 'object'])).toThrow(AgUiProjectionError);
    expect(() =>
      sanitizeToolArguments(
        'read_file',
        { path: 'x'.repeat(200) },
        { defaultAllowedArgumentKeys: ['path'], maxArgumentChars: 50 },
      ),
    ).toThrow(AgUiProjectionError);
  });

  it('redacts and truncates tool results', () => {
    const content = sanitizeToolResult(
      { ok: true, password: 'hidden-value', detail: 'x'.repeat(200) },
      { maxResultChars: 80 },
    );
    expect(content).not.toContain('hidden-value');
    expect(content).toContain('[REDACTED]');
    expect(content).toContain('...[truncated]');

    const text = sanitizeToolResult('token=abc Bearer abcdefghijklmnop', { maxResultChars: 200 });
    expect(text).not.toContain('abc');
    expect(text).not.toContain('abcdefghijklmnop');

    const jsonText = sanitizeToolResult('{"password":"hunter2","ok":true}', { maxResultChars: 200 });
    expect(jsonText).not.toContain('hunter2');
    expect(jsonText).toContain('[REDACTED]');
  });

  it('enforces organization, principal and sensitivity boundaries', () => {
    expect(denialReason(canonicalEvent({ type: 'run.started' }))).toBe('allowed');
    expect(denialReason(canonicalEvent({ type: 'run.started', orgId: 'org-2' }))).toBe('cross-org');
    expect(
      denialReason({ ...canonicalEvent({ type: 'run.started' }), orgId: undefined }),
    ).toBe('missing-org');
    expect(
      denialReason(canonicalEvent({ type: 'run.started', principal: { type: 'user', id: 'user-2' } })),
    ).toBe('principal-mismatch');
    expect(denialReason(canonicalEvent({ type: 'run.started', sensitivity: 'restricted' }))).toBe('restricted');
    expect(
      denialReason(canonicalEvent({ type: 'run.started', sensitivity: 'internal' }), {
        ...agUiViewer,
        policy: { maxSensitivity: 'public' },
      }),
    ).toBe('sensitivity-exceeded');
    expect(
      denialReason(
        { ...canonicalEvent({ type: 'run.started' }), orgId: undefined },
        { ...agUiViewer, policy: { allowMissingOrgId: true } },
      ),
    ).toBe('allowed');
    expect(
      denialReason(canonicalEvent({ type: 'run.started', principal: { type: 'system', id: 'engine' } })),
    ).toBe('allowed');
    expect(
      denialReason(canonicalEvent({ type: 'run.started', principal: { type: 'system', id: 'engine' } }), {
        ...agUiViewer,
        policy: { allowSystemPrincipal: false },
      }),
    ).toBe('principal-mismatch');
    expect(
      denialReason(canonicalEvent({ type: 'run.started', orgId: 'org-2', principal: { type: 'system', id: 'engine' } })),
    ).toBe('cross-org');
  });

  it('identifies credential and prompt keys', () => {
    expect(isSecretKey('apiKey')).toBe(true);
    expect(isSecretKey('systemPrompt')).toBe(true);
    expect(isSecretKey('prompt')).toBe(true);
    expect(isSecretKey('status')).toBe(false);
  });
});
