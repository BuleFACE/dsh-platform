/**
 * B32-I14b · 预设发布门 + 清单快照固化 / 篡改检测。
 *
 * 三条判据（台账 B32-I14b criteria 原文）：
 *  1. 渲染失败的预设在发布门被拒并返 `PRESET_RENDER_FAILED`（附原因）；
 *  2. 渲染成功时发布固化清单快照，快照版本与预设版本同号且事后不可改写；
 *  3. 快照被篡改时发布或加载报错。
 *
 * 边界：本模块不写盘、不读 env、不碰 HTTP 控制器（`preset.controller.ts` 归 I11）；
 * 发布门作为纯函数回调供装配侧接入，不自造第二套合成 / 渲染入口（沿用 I14a `renderPresetPatch`）。
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { PresetComposeError } from './preset-composer.js';
import type { OrgConfig } from './org-config.repository.js';
import type { Preset } from './preset.repository.js';
import {
  PresetRenderError,
  renderPresetPatch,
  type AvailableToolsByServer,
  type RenderPresetPatchResult,
} from '../preset-materialize/render.js';

/** 渲染失败被发布门拒绝：确定性错误码，调用方按 code 判定，不靠错误文本匹配。 */
export const PRESET_RENDER_FAILED = 'PRESET_RENDER_FAILED' as const;
/** 清单快照校验未过（字节被改 / digest 不符）。 */
export const PRESET_MANIFEST_TAMPERED = 'PRESET_MANIFEST_TAMPERED' as const;

/** 发布门拒绝时附带的原始原因：保留渲染 / 合成侧的确定性 code 与可读消息。 */
export interface PublishFailureReason {
  originCode: string;
  message: string;
}

/** 发布门拒绝：`code` 恒为 `PRESET_RENDER_FAILED`，`reason` 指向原始失败点。 */
export class PresetPublishGateError extends Error {
  readonly code: typeof PRESET_RENDER_FAILED;
  readonly reason: PublishFailureReason;

  constructor(reason: PublishFailureReason) {
    super(`预设发布门拒绝：${reason.message}`);
    this.name = 'PresetPublishGateError';
    this.code = PRESET_RENDER_FAILED;
    this.reason = reason;
  }
}

/** 快照篡改：加载侧校验未过，fail-closed 不允许使用被改的清单。 */
export class PresetManifestTamperError extends Error {
  readonly code: typeof PRESET_MANIFEST_TAMPERED;
  readonly reason: string;

  constructor(reason: string) {
    super(`预设清单快照被篡改：${reason}`);
    this.name = 'PresetManifestTamperError';
    this.code = PRESET_MANIFEST_TAMPERED;
    this.reason = reason;
  }
}

/**
 * 发布时固化的清单快照。`manifest` 与整棵快照深冻结，事后不可改写；
 * `digest` 覆盖快照核心字段（presetId / presetVersion / orgId / model / manifest）。
 */
export interface ManifestSnapshot {
  readonly presetId: string;
  readonly presetVersion: number;
  readonly orgId: string | null;
  readonly model: string | null;
  readonly manifest: Record<string, unknown>;
  readonly digest: string;
  readonly publishedAt: string;
}

export interface PublishGateInput {
  preset: Preset;
  /** 预设所属组织；平台通用预设（orgId=null）允许传 null。 */
  org: OrgConfig | null;
  /** 每个 MCP server 的可用工具清单（来自登记连接 tools/list 探测）。 */
  availableTools: AvailableToolsByServer;
  /** 发布时间戳（ISO 字符串）；缺省取调用时。 */
  publishedAt?: string;
}

export interface PublishGateResult {
  snapshot: ManifestSnapshot;
  render: RenderPresetPatchResult;
}

/** 规范化序列化：对象键名排序、数组保序、undefined 丢弃；同输入必得同字节。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const parts = keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${parts.join(',')}}`;
}

function sha256Hex(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/** 递归深冻结：冻结后在严格模式下任何赋值都会抛 TypeError。 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
  } else {
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return Object.freeze(value);
}

/** 渲染只吃 published（沿用 composer `not-published` 语义）；发布门探针把草稿按“发布后形态”复制一份渲染。 */
function probePreset(preset: Preset): Preset {
  return { ...preset, status: 'published' };
}

/** 从快照 manifest 取模型（manifest.model 非字符串或缺失时记 null，不猜默认值）。 */
function manifestModel(manifest: Record<string, unknown>): string | null {
  const model = manifest.model;
  return typeof model === 'string' && model.trim() !== '' ? model : null;
}

function snapshotCore(snapshot: ManifestSnapshot): {
  presetId: string;
  presetVersion: number;
  orgId: string | null;
  model: string | null;
  manifest: Record<string, unknown>;
} {
  return {
    presetId: snapshot.presetId,
    presetVersion: snapshot.presetVersion,
    orgId: snapshot.orgId,
    model: snapshot.model,
    manifest: snapshot.manifest,
  };
}

/** 构造快照：版本号与预设版本同号；manifest 与快照整体深冻结；digest 覆盖核心字段。 */
function buildSnapshot(
  preset: Preset,
  render: RenderPresetPatchResult,
  publishedAt: string,
): ManifestSnapshot {
  if (render.meta.presetVersion !== preset.version) {
    throw new PresetPublishGateError({
      originCode: 'VERSION_MISMATCH',
      message: `渲染版本 ${String(render.meta.presetVersion)} 与预设版本 ${String(preset.version)} 不一致`,
    });
  }
  const core = {
    presetId: preset.presetId,
    presetVersion: preset.version,
    orgId: preset.orgId,
    model: manifestModel(preset.manifest),
    manifest: deepFreeze({ ...preset.manifest }),
  };
  const digest = sha256Hex(canonicalJson(core));
  return Object.freeze({ ...core, digest, publishedAt });
}

/**
 * 发布门：先渲染探针形态的预设；合成 / 渲染任一失败即拒绝并附原始原因；
 * 渲染成功则固化不可改写快照。
 *
 * @throws {PresetPublishGateError} 渲染失败（compose / render 任一错误被归并到本错误码）。
 */
export function evaluatePresetPublishGate(input: PublishGateInput): PublishGateResult {
  let render: RenderPresetPatchResult;
  try {
    render = renderPresetPatch(
      { preset: probePreset(input.preset), org: input.org ?? emptyProbeOrg() },
      input.availableTools,
    );
  } catch (error) {
    const originCode =
      error instanceof PresetComposeError || error instanceof PresetRenderError
        ? error.code
        : 'UNKNOWN';
    const message = error instanceof Error ? error.message : String(error);
    throw new PresetPublishGateError({ originCode, message });
  }
  const publishedAt = input.publishedAt ?? new Date().toISOString();
  const snapshot = buildSnapshot(input.preset, render, publishedAt);
  return { snapshot, render };
}

/** 平台通用预设探针组织：仅用于通过 composer 组织形状校验，不写库、不发牌。 */
function emptyProbeOrg(): OrgConfig {
  return {
    orgId: '',
    name: '',
    parentOrgId: null,
    responsibilities: '',
    members: [],
    subscriptions: [],
    schedules: [],
    createdAt: '',
    updatedAt: '',
  };
}

export type VerifyResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: typeof PRESET_MANIFEST_TAMPERED; readonly reason: string };

/**
 * 校验快照：重算核心字段 digest 与快照内 digest 做常量时间比对；
 * 任一核心字段被改（哪怕一个字节）都判篡改。
 */
export function verifyManifestSnapshot(snapshot: ManifestSnapshot): VerifyResult {
  if (typeof snapshot.digest !== 'string' || !/^[0-9a-f]{64}$/.test(snapshot.digest)) {
    return { ok: false, code: PRESET_MANIFEST_TAMPERED, reason: '快照 digest 形状非法（非 64 位十六进制）' };
  }
  const expected = sha256Hex(canonicalJson(snapshotCore(snapshot)));
  const actualBuf = Buffer.from(expected, 'utf8');
  const storedBuf = Buffer.from(snapshot.digest, 'utf8');
  if (actualBuf.length !== storedBuf.length || !timingSafeEqual(actualBuf, storedBuf)) {
    return { ok: false, code: PRESET_MANIFEST_TAMPERED, reason: '核心字段与 digest 不符（清单内容被改）' };
  }
  return { ok: true };
}

/** 加载侧校验入口：校验未过即抛 `PresetManifestTamperError`，fail-closed。 */
export function verifySnapshotOrThrow(snapshot: ManifestSnapshot): void {
  const result = verifyManifestSnapshot(snapshot);
  if (!result.ok) {
    throw new PresetManifestTamperError(result.reason);
  }
}
