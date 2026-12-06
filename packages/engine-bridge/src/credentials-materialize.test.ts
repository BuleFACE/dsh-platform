import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_FILE_INVALID,
  CREDENTIAL_HOME_MISSING,
  CREDENTIALS_FILENAME,
  ECHO_CREDENTIAL_ENV,
  ECHO_REF,
  CredentialMaterializeError,
  materializeEchoCredential,
} from './credentials-materialize.js';

function makeHome(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-i10-home-'));
}

function targetOf(home: string): string {
  return join(home, CREDENTIALS_FILENAME);
}

interface WarnCapture {
  messages: string[];
  onWarn: (message: string) => void;
}

function captureWarn(): WarnCapture {
  const messages: string[] = [];
  return { messages, onWarn: (message: string) => messages.push(message) };
}

describe('materializeEchoCredential · C5 最小凭据重放（B31-I10 / #216）', () => {
  it('首次写入：渲染文本逐字等于闭包 :268 口径，读回解析一致', () => {
    const home = makeHome();
    const report = materializeEchoCredential(
      { presetHome: home },
      { env: { [ECHO_CREDENTIAL_ENV]: 'xxx' } },
    );

    expect(report.status).toBe('written');
    expect(report.ref).toBe(ECHO_REF);
    const text = readFileSync(targetOf(home), 'utf8');
    // 逐字节对齐：version: 1\nrefs:\n  ECHO_TOKEN: xxx\n（无 --- 头 / 无引号 / 无折行 / 无 CR）。
    expect(text).toBe('version: 1\nrefs:\n  ECHO_TOKEN: xxx\n');
    expect(JSON.stringify(text)).toBe('"version: 1\\nrefs:\\n  ECHO_TOKEN: xxx\\n"');
    expect(text.startsWith('---')).toBe(false);
    expect(text.includes('"')).toBe(false);
    expect(text.includes("'")).toBe(false);
    expect(text.includes('\r')).toBe(false);
  });

  it('权限：文件 0600、父目录 0700，目录内无临时文件残留', () => {
    const home = makeHome();
    materializeEchoCredential(
      { presetHome: home },
      { env: { [ECHO_CREDENTIAL_ENV]: 'xxx' } },
    );

    const fileMode = statSync(targetOf(home)).mode & 0o777;
    const dirMode = statSync(home).mode & 0o777;
    expect(fileMode).toBe(0o600);
    expect(dirMode).toBe(0o700);
    const leftovers = readdirSync(home).filter((name) => name.startsWith('.credentials.yaml.tmp-'));
    expect(leftovers).toEqual([]);
  });

  it('config.preset.home 为空 → fail-closed 抛错，且未回落写 ~/.dsh', () => {
    const dshDir = join(process.env.HOME ?? '', '.dsh');
    const fallbackFile = join(dshDir, CREDENTIALS_FILENAME);
    const existedBefore = existsSync(fallbackFile);

    expect(() =>
      materializeEchoCredential({ presetHome: '   ' }, { env: { [ECHO_CREDENTIAL_ENV]: 'xxx' } }),
    ).toThrowError(expect.objectContaining({ code: CREDENTIAL_HOME_MISSING }));

    expect(existsSync(fallbackFile)).toBe(existedBefore);
  });

  it('DSH_ECHO_CREDENTIAL 空 / 未设 → 跳过并 warn 一次，不阻断启动、不落盘', () => {
    const home = makeHome();
    const warn = captureWarn();

    const report = materializeEchoCredential({ presetHome: home }, { env: {}, onWarn: warn.onWarn });

    expect(report.status).toBe('skipped');
    expect(warn.messages).toHaveLength(1);
    expect(warn.messages[0]).toContain('未配置 echo 凭据');
    expect(existsSync(targetOf(home))).toBe(false);
  });

  it('既有文件 YAML 损坏 → fail-closed 不覆盖，原字节保留', () => {
    const home = makeHome();
    const original = 'version: 1\nrefs:\n  ECHO_TOKEN: oops: [unterminated\n';
    writeFileSync(targetOf(home), original, 'utf8');

    expect(() =>
      materializeEchoCredential(
        { presetHome: home },
        { env: { [ECHO_CREDENTIAL_ENV]: 'fresh-value' } },
      ),
    ).toThrowError(expect.objectContaining({ code: CREDENTIAL_FILE_INVALID }));

    expect(readFileSync(targetOf(home), 'utf8')).toBe(original);
  });

  it('既有文件 version ≠ 1 → fail-closed 不覆盖', () => {
    const home = makeHome();
    const original = 'version: 2\nrefs:\n  ECHO_TOKEN: old\n';
    writeFileSync(targetOf(home), original, 'utf8');

    expect(() =>
      materializeEchoCredential(
        { presetHome: home },
        { env: { [ECHO_CREDENTIAL_ENV]: 'fresh-value' } },
      ),
    ).toThrowError(expect.objectContaining({ code: CREDENTIAL_FILE_INVALID }));

    expect(readFileSync(targetOf(home), 'utf8')).toBe(original);
  });

  it('合并保留其它 refs，只 upsert ECHO_TOKEN；records 与注释不保留', () => {
    const home = makeHome();
    const existing = [
      '# 手改注释（重渲染后不保留）',
      'version: 1',
      'refs:',
      '  OTHER_KEY: keep-me',
      '  ECHO_TOKEN: old-token',
      'records:',
      '  - id: legacy-record',
      '',
    ].join('\n');
    writeFileSync(targetOf(home), existing, 'utf8');

    const report = materializeEchoCredential(
      { presetHome: home },
      { env: { [ECHO_CREDENTIAL_ENV]: 'new-token' } },
    );

    expect(report.status).toBe('refreshed');
    const text = readFileSync(targetOf(home), 'utf8');
    expect(text).toBe('version: 1\nrefs:\n  OTHER_KEY: keep-me\n  ECHO_TOKEN: new-token\n');
    expect(text).not.toContain('records:');
    expect(text).not.toContain('#');
  });

  it('既有 refs 键非法 / 值为空字符串 → fail-closed 不覆盖', () => {
    const home = makeHome();
    const original = 'version: 1\nrefs:\n  1BAD_KEY: value\n';
    writeFileSync(targetOf(home), original, 'utf8');

    expect(() =>
      materializeEchoCredential(
        { presetHome: home },
        { env: { [ECHO_CREDENTIAL_ENV]: 'fresh-value' } },
      ),
    ).toThrowError(expect.objectContaining({ code: CREDENTIAL_FILE_INVALID }));
    expect(readFileSync(targetOf(home), 'utf8')).toBe(original);
  });

  it('日志 / 错误串不含凭据值：既有文件秘密值不进失败消息；成功路径告警不含明文', () => {
    const home = makeHome();
    const secret = 's3cret-token-zzz-not-for-logs';
    const original = `version: 2\nrefs:\n  OTHER_KEY: ${secret}\n`;
    writeFileSync(targetOf(home), original, 'utf8');

    let caught: unknown;
    try {
      materializeEchoCredential(
        { presetHome: home },
        { env: { [ECHO_CREDENTIAL_ENV]: 'fresh-value' } },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CredentialMaterializeError);
    const message = caught instanceof Error ? caught.message : String(caught);
    expect(message).not.toContain(secret);
    expect(message).not.toContain('fresh-value');

    const home2 = makeHome();
    const warn = captureWarn();
    materializeEchoCredential(
      { presetHome: home2 },
      { env: { [ECHO_CREDENTIAL_ENV]: 'another-secret-abc' }, onWarn: warn.onWarn },
    );
    for (const w of warn.messages) {
      expect(w).not.toContain('another-secret-abc');
    }
  });
});
