/**
 * B33-I08 单测：turn 信封装配 + 冻结 schema 校验。
 *
 * 判据：门面组出的信封必须过 `b33-command-envelope.v1.json`；schemaVersion 固定 1.0；
 * 三条命令样例仍合法；跨字段一致性（type === command.<verb>）由语义补校兜住。
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  buildTurnEnvelope,
  commandSubject,
  CommandEnvelopeError,
  COMMAND_PRODUCER,
  COMMAND_SCHEMA_VERSION,
} from './envelope.js';
import { validateCommandEnvelope } from './schema-validator.js';
import type { CommandPrincipal } from './principal.js';

const PRINCIPAL: CommandPrincipal = { id: 'key:abc123', kind: 'service', scopes: ['session:write'] };
const NOW = new Date('2026-12-09T12:00:00.000Z');

function repoRoot(): string {
  return resolve(dirname(__filename), '..', '..', '..', '..');
}

describe('turn 信封装配', () => {
  it('组出的信封过冻结 schema，字段口径正确', () => {
    const envelope = buildTurnEnvelope({
      sessionId: 's-8f2c1a',
      principal: PRINCIPAL,
      input: '帮我看下这个报错',
      presetId: 'dsh-default',
      traceId: 'b7c1e0d2',
      now: NOW,
      newCommandId: () => '01JC4Z9K3M8Q2V7T5R1W6X0Y4B',
    });

    const result = validateCommandEnvelope(envelope);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);

    expect(envelope.verb).toBe('turn');
    expect(envelope.domain).toBe('business');
    expect(envelope.type).toBe('command.turn');
    expect(envelope.schemaVersion).toBe(COMMAND_SCHEMA_VERSION);
    expect(envelope.producer).toBe(COMMAND_PRODUCER);
    expect(envelope.sessionId).toBe('s-8f2c1a');
    expect(envelope.issuedAt).toBe('2026-12-09T12:00:00.000Z');
    expect(envelope.deadlineMs).toBe(120_000);
    expect(envelope.caller).toEqual({ kind: 'service', id: 'key:abc123', scopes: ['session:write'] });
    expect(envelope.traceId).toBe('b7c1e0d2');
    expect(envelope.payload).toEqual({ input: '帮我看下这个报错', presetId: 'dsh-default' });
  });

  it('缺省字段不进信封；commandId 缺省生成 ULID 形状', () => {
    const envelope = buildTurnEnvelope({ sessionId: 's-1', principal: PRINCIPAL, now: NOW });
    expect(validateCommandEnvelope(envelope).ok).toBe(true);
    expect(envelope.payload).toBeUndefined();
    expect(envelope.traceId).toBeUndefined();
    expect(envelope.commandId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
    expect(envelope.commandId.length).toBeGreaterThanOrEqual(8);
  });

  it('主题为 dsh.cmd.<sessionId>.turn', () => {
    expect(commandSubject('s-8f2c1a', 'turn')).toBe('dsh.cmd.s-8f2c1a.turn');
  });

  it('非法 sessionId → CommandEnvelopeError（不发流）', () => {
    expect(() =>
      buildTurnEnvelope({ sessionId: 'bad sid!', principal: PRINCIPAL, now: NOW }),
    ).toThrow(CommandEnvelopeError);
  });

  it('无 payload.dsh 属合法降级（degraded），不是 invalid', () => {
    const envelope = buildTurnEnvelope({ sessionId: 's-1', principal: PRINCIPAL, now: NOW });
    expect(validateCommandEnvelope(envelope).ok).toBe(true);
  });
});

describe('冻结 schema 样例回归', () => {
  const samples = ['command-turn.json', 'command-close.json', 'command-resume.json'] as const;
  for (const file of samples) {
    it(`${file} 仍校验通过`, () => {
      const raw = readFileSync(resolve(repoRoot(), 'docs/design/schemas/samples', file), 'utf8');
      const envelope = JSON.parse(raw) as unknown;
      expect(validateCommandEnvelope(envelope).ok).toBe(true);
    });
  }
});

describe('语义补校', () => {
  it('type 与 verb 不一致 → invalid', () => {
    const envelope = {
      commandId: '01JC4Z9K3M8Q2V7T5R1W6X0Y4B',
      sessionId: 's-1',
      verb: 'turn',
      type: 'command.close',
      issuedAt: '2026-12-09T12:00:00.000Z',
      producer: 'platform-core',
      schemaVersion: '1.0',
    };
    const result = validateCommandEnvelope(envelope);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.path === '/type')).toBe(true);
  });
});
