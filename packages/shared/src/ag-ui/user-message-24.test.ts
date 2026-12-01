/**
 * 24 批 3-1 · user.message → AG-UI 用户消息三连投影单测（用户气泡持久化链路投影侧覆盖）。
 */
import { describe, expect, it } from 'vitest';
import { AgUiEventProjector } from './projector.js';
import { agUiViewer, canonicalEvent } from './fixtures.js';

describe('24 批 3-1 · user.message 投影', () => {
  it('用户文本投影为 TEXT_MESSAGE_START(role=user)＋CONTENT＋END 三连', () => {
    const projector = new AgUiEventProjector();
    const events = projector.project(
      canonicalEvent({
        type: 'user.message',
        payloadInline: { text: '你好，世界', turnId: 'turn-1' },
      }),
      agUiViewer,
    ).events;
    expect(events.map((e) => e.type)).toEqual([
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
    ]);
    const start = events[0] as { role?: string; messageId: string };
    const content = events[1] as { delta: string; messageId: string };
    expect(start.role).toBe('user');
    expect(content.delta).toBe('你好，世界');
    expect(content.messageId).toBe(start.messageId);
    expect(start.messageId).toContain('user-turn-1');
  });

  it('空文本用户消息仍产出三连（delta 为空串，门户侧按长度过滤）', () => {
    const projector = new AgUiEventProjector();
    const events = projector.project(
      canonicalEvent({ type: 'user.message', payloadInline: { text: '', turnId: 'turn-2' } }),
      agUiViewer,
    ).events;
    expect(events).toHaveLength(3);
    expect((events[1] as { delta: string }).delta).toBe('');
  });
});
