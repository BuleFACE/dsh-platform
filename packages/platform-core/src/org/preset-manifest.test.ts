import { describe, expect, it } from 'vitest';
import {
  PRESET_MANIFEST_TAMPERED,
  PRESET_RENDER_FAILED,
  PresetManifestTamperError,
  PresetPublishGateError,
  evaluatePresetPublishGate,
  verifyManifestSnapshot,
  verifySnapshotOrThrow,
  type ManifestSnapshot,
} from './preset-manifest.js';
import type { OrgConfig } from './org-config.repository.js';
import type { Preset } from './preset.repository.js';

const SERVER = 'http://platform-core:8080/mcp';

function preset(over: Partial<Preset> = {}): Preset {
  return {
    presetId: 'prs_01HZ0000000000000000000001',
    name: '管家-标准',
    orgId: null,
    version: 3,
    manifest: {
      systemPrompt: '你是组织管家。只做三件事：拆任务、查成员、改日程。',
      model: 'qwen3-flash-next',
      mcp: [{ server: SERVER, tools: ['task.create', 'task.get'], tokenRef: 'mcp:butler:self' }],
      plugins: [{ name: 'memory', package: '@dsh/plugin-memory', config: { window: 20 } }],
    },
    status: 'published',
    publishedAt: '2026-12-01T00:00:00.000Z',
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

function org(over: Partial<OrgConfig> = {}): OrgConfig {
  return {
    orgId: 'org-1',
    name: '信息技术部',
    parentOrgId: null,
    responsibilities: '负责公司 IT 运维与系统集成',
    members: [
      { uid: 'u1', role: 'owner' },
      { uid: 'u2', role: 'member' },
    ],
    subscriptions: ['dsh:knowledge'],
    schedules: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  };
}

const AVAILABLE: Record<string, string[]> = {
  [SERVER]: ['task.create', 'task.get', 'task.extra'],
};

describe('发布门 · B32-I14b', () => {
  it('合成失败（bad-mcp）被拒：错误码 PRESET_RENDER_FAILED，附原始 originCode 与消息', () => {
    const broken = preset({
      manifest: { model: 'm', mcp: [{ server: 'not-a-url', tools: ['a.tool'] }] },
    });
    try {
      evaluatePresetPublishGate({ preset: broken, org: org(), availableTools: {} });
      throw new Error('应当被发布门拒绝');
    } catch (error) {
      expect(error).toBeInstanceOf(PresetPublishGateError);
      const gate = error as PresetPublishGateError;
      expect(gate.code).toBe(PRESET_RENDER_FAILED);
      expect(gate.reason.originCode).toBe('bad-mcp');
      expect(gate.reason.message).toContain('not-a-url');
    }
  });

  it('渲染失败（工具交集为空）被拒：originCode 透传 PRESET_TOOL_INTERSECT_EMPTY，不静默放行', () => {
    try {
      evaluatePresetPublishGate({
        preset: preset(),
        org: org(),
        availableTools: { [SERVER]: ['other.tool'] },
      });
      throw new Error('应当被发布门拒绝');
    } catch (error) {
      expect(error).toBeInstanceOf(PresetPublishGateError);
      const gate = error as PresetPublishGateError;
      expect(gate.code).toBe(PRESET_RENDER_FAILED);
      expect(gate.reason.originCode).toBe('PRESET_TOOL_INTERSECT_EMPTY');
      expect(gate.reason.message).toContain(SERVER);
    }
  });

  it('草稿预设可走发布门探针：快照版本与预设版本同号，digest 为 64 位十六进制且两次固化一致', () => {
    const draft = preset({ status: 'draft' });
    const a = evaluatePresetPublishGate({ preset: draft, org: org(), availableTools: AVAILABLE });
    const b = evaluatePresetPublishGate({ preset: draft, org: org(), availableTools: AVAILABLE });

    expect(a.snapshot.presetVersion).toBe(draft.version);
    expect(a.snapshot.presetVersion).toBe(3);
    expect(a.snapshot.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(a.snapshot.digest).toBe(b.snapshot.digest);
    expect(a.render.meta.presetVersion).toBe(draft.version);
  });

  it('快照深冻结：整棵快照与 manifest 不可改写，严格模式下赋值抛 TypeError', () => {
    const { snapshot } = evaluatePresetPublishGate({
      preset: preset(),
      org: org(),
      availableTools: AVAILABLE,
    });

    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.manifest)).toBe(true);
    expect(() => {
      snapshot.presetVersion = 99;
    }).toThrow(TypeError);
    expect(() => {
      snapshot.manifest.model = 'tampered';
    }).toThrow(TypeError);
  });
});

describe('快照篡改检测 · B32-I14b', () => {
  function cleanSnapshot(): ManifestSnapshot {
    return evaluatePresetPublishGate({
      preset: preset(),
      org: org(),
      availableTools: AVAILABLE,
    }).snapshot;
  }

  it('干净快照校验通过：verify ok=true，verifyOrThrow 不抛', () => {
    const snapshot = cleanSnapshot();
    expect(verifyManifestSnapshot(snapshot)).toEqual({ ok: true });
    expect(() => verifySnapshotOrThrow(snapshot)).not.toThrow();
  });

  it('manifest 改一个字节即判篡改：code PRESET_MANIFEST_TAMPERED，verifyOrThrow 抛错', () => {
    const snapshot = cleanSnapshot();
    const tampered: ManifestSnapshot = {
      ...snapshot,
      manifest: { ...snapshot.manifest, model: 'tampered-model' },
    };

    const result = verifyManifestSnapshot(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe(PRESET_MANIFEST_TAMPERED);
      expect(result.reason).toContain('digest');
    }
    expect(() => verifySnapshotOrThrow(tampered)).toThrow(PresetManifestTamperError);
  });

  it('plugins 配置被改同样判篡改（不只盯顶层 model）', () => {
    const snapshot = cleanSnapshot();
    const originalPlugins = snapshot.manifest.plugins as Array<Record<string, unknown>>;
    const tampered: ManifestSnapshot = {
      ...snapshot,
      manifest: { ...snapshot.manifest, plugins: [{ ...originalPlugins[0]!, config: { window: 999 } }] },
    };

    const result = verifyManifestSnapshot(tampered);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(PRESET_MANIFEST_TAMPERED);
  });

  it('digest 形状非法（非 64 位十六进制）直接判篡改，不进入内容比对', () => {
    const snapshot = cleanSnapshot();
    const broken: ManifestSnapshot = { ...snapshot, digest: 'not-hex' };
    const result = verifyManifestSnapshot(broken);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(PRESET_MANIFEST_TAMPERED);
  });
});
