import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  CREDENTIAL_FILE_INVALID,
  CREDENTIAL_HOME_MISSING,
  CREDENTIAL_INPUT_INVALID,
  CREDENTIAL_LOCK_TIMEOUT,
  CREDENTIALS_FILENAME,
  ECHO_CREDENTIAL_ENV,
  ECHO_REF,
  MCP_CREDENTIALS_ENV,
  CredentialMaterializeError,
  materializeEchoCredential,
  materializeMcpCredentials,
  removeCredentialKey,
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

// ============ B39-I02 · MCP 多键合并与写入串行化（issue #452） ============
//
// 判据口径：**并发写 3 个连接 ⇒ 3 个 MCP_* 键都在，且 YAML 可解析**。
// 「原子写就够了」是错的直觉——原子写只防写坏文件，不防丢更新：
// 两个写者各自 read 旧 refs、各自 rename，后 rename 的覆盖前一个。
// 下面的并发用例正是这条直觉的反例闸门（去掉串行化即红，见回执「红因证据」）。

const CONN_A = '01J8Z5Q9K4N7P2R6T8V0W3XY4M';
const CONN_B = '01J8Z5Q9K4N7P2R6T8V0W3XY4N';
const CONN_C = '01J8Z5Q9K4N7P2R6T8V0W3XY4P';

function envFor(entries: ReadonlyArray<{ connectionId: string; token: string }>): NodeJS.ProcessEnv {
  return { [MCP_CREDENTIALS_ENV]: JSON.stringify(entries) };
}

function parsed(home: string): { version: number; refs: Record<string, string> } {
  return parseYaml(readFileSync(targetOf(home), 'utf8')) as {
    version: number;
    refs: Record<string, string>;
  };
}

function lockDirOf(home: string): string {
  return `${targetOf(home)}.lock`;
}

describe('materializeMcpCredentials · 多键合并 + 串行化（B39-I02 / #452）', () => {
  it('并发写 3 个连接 ⇒ 3 个 MCP_* 键都在，且 YAML 可解析（量化判据）', async () => {
    const home = makeHome();
    const writers: ReadonlyArray<{ connectionId: string; token: string }> = [
      { connectionId: CONN_A, token: 'tok-a' },
      { connectionId: CONN_B, token: 'tok-b' },
      { connectionId: CONN_C, token: 'tok-c' },
    ];

    // 三个连接各自触发物化：并发、互不知情、各自只带自己那一条。
    const reports = await Promise.all(
      writers.map((writer) =>
        materializeMcpCredentials({ presetHome: home }, { env: envFor([writer]) }),
      ),
    );

    expect(reports).toHaveLength(3);
    const doc = parsed(home);
    expect(doc.version).toBe(1);
    const mcpKeys = Object.keys(doc.refs).filter((key) => key.startsWith('MCP_'));
    // 丢更新就会 < 3：后 rename 的覆盖前一个，这正是本条要堵的口子。
    // 顺序不断言（并发合并先后决定文件内行序），只断言键集合与值。
    expect(mcpKeys).toHaveLength(3);
    expect([...mcpKeys].sort()).toEqual([`MCP_${CONN_A}`, `MCP_${CONN_B}`, `MCP_${CONN_C}`].sort());
    expect(doc.refs[`MCP_${CONN_A}`]).toBe('tok-a');
    expect(doc.refs[`MCP_${CONN_B}`]).toBe('tok-b');
    expect(doc.refs[`MCP_${CONN_C}`]).toBe('tok-c');
  }, 30_000);

  it('并发写 3 轮 × 3 连接 ⇒ 15 个键一个不少（重复抑制偶发通过）', async () => {
    const home = makeHome();
    const rounds = [
      ['R1A', 'R1B', 'R1C'],
      ['R2A', 'R2B', 'R2C'],
      ['R3A', 'R3B', 'R3C'],
    ];
    const expected: string[] = [];
    for (const round of rounds) {
      const writers = round.map((connectionId, index) => ({ connectionId, token: `${connectionId}-tok-${index}` }));
      for (const writer of writers) expected.push(`MCP_${writer.connectionId}`);
      await Promise.all(
        writers.map((writer) =>
          materializeMcpCredentials({ presetHome: home }, { env: envFor([writer]) }),
        ),
      );
    }

    const doc = parsed(home);
    const mcpKeys = Object.keys(doc.refs).sort();
    expect(mcpKeys).toEqual([...expected].sort());
    for (const key of expected) {
      expect(typeof doc.refs[key]).toBe('string');
      expect(doc.refs[key]).not.toBe('');
    }
  }, 60_000);

  it('单次调用带 N 条条目 ⇒ 一次 read-modify-write 落地全部键', async () => {
    const home = makeHome();
    const report = await materializeMcpCredentials(
      { presetHome: home },
      {
        env: envFor([
          { connectionId: CONN_A, token: 'tok-a' },
          { connectionId: CONN_B, token: 'tok-b' },
          { connectionId: CONN_C, token: 'tok-c' },
        ]),
      },
    );

    expect(report.status).toBe('written');
    expect(report.refs).toEqual([`MCP_${CONN_A}`, `MCP_${CONN_B}`, `MCP_${CONN_C}`]);
    expect(Object.keys(parsed(home).refs)).toHaveLength(3);
    // 渲染口径：手写模板，无 --- 头、无引号、无 CR。
    const text = readFileSync(targetOf(home), 'utf8');
    expect(text.startsWith('version: 1\nrefs:\n')).toBe(true);
    expect(text.includes('"')).toBe(false);
    expect(text.includes('\r')).toBe(false);
  });

  it('与 legacy ECHO_TOKEN 共存互不覆盖（多键是单键的超集）', async () => {
    const home = makeHome();
    await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_A, token: 'tok-a' }]) },
    );
    const echoReport = materializeEchoCredential(
      { presetHome: home },
      { env: { [ECHO_CREDENTIAL_ENV]: 'echo-xxx' } },
    );
    expect(echoReport.status).toBe('refreshed');

    const afterEcho = parsed(home).refs;
    expect(afterEcho[ECHO_REF]).toBe('echo-xxx');
    expect(afterEcho[`MCP_${CONN_A}`]).toBe('tok-a');

    const second = await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_B, token: 'tok-b' }]) },
    );
    expect(second.status).toBe('refreshed');
    const finalRefs = parsed(home).refs;
    expect(Object.keys(finalRefs).sort()).toEqual(
      [ECHO_REF, `MCP_${CONN_A}`, `MCP_${CONN_B}`].sort(),
    );
    expect(finalRefs[ECHO_REF]).toBe('echo-xxx');
  });

  it('非法 connectionId ⇒ fail-closed 且一个键都不写（未创建文件）', async () => {
    const home = makeHome();
    await expect(
      materializeMcpCredentials(
        { presetHome: home },
        {
          env: envFor([
            { connectionId: CONN_A, token: 'tok-a' },
            { connectionId: 'a b', token: 'tok-bad' },
          ]),
        },
      ),
    ).rejects.toMatchObject({ code: CREDENTIAL_INPUT_INVALID });

    expect(existsSync(targetOf(home))).toBe(false);
    // 未写盘 ⇒ 连锁也不该残留
    expect(existsSync(lockDirOf(home))).toBe(false);
  });

  it('env JSON 非法 / 形状不对 ⇒ fail-closed 且未写盘', async () => {
    const home = makeHome();
    await expect(
      materializeMcpCredentials({ presetHome: home }, { env: { [MCP_CREDENTIALS_ENV]: '{not json' } }),
    ).rejects.toMatchObject({ code: CREDENTIAL_INPUT_INVALID });
    await expect(
      materializeMcpCredentials(
        { presetHome: home },
        { env: { [MCP_CREDENTIALS_ENV]: JSON.stringify({ connectionId: CONN_A }) } },
      ),
    ).rejects.toMatchObject({ code: CREDENTIAL_INPUT_INVALID });
    await expect(
      materializeMcpCredentials(
        { presetHome: home },
        { env: envFor([{ connectionId: CONN_A, token: '   ' }]) },
      ),
    ).rejects.toMatchObject({ code: CREDENTIAL_INPUT_INVALID });
    expect(existsSync(targetOf(home))).toBe(false);
  });

  it('未配置 DSH_MCP_CREDENTIALS ⇒ skipped + 一次 warn，不落盘不建目录', async () => {
    const home = makeHome();
    const warn = captureWarn();
    const report = await materializeMcpCredentials(
      { presetHome: home },
      { env: {}, onWarn: warn.onWarn },
    );
    expect(report.status).toBe('skipped');
    expect(report.refs).toEqual([]);
    expect(warn.messages).toHaveLength(1);
    expect(existsSync(targetOf(home))).toBe(false);
  });

  it('config.preset.home 为空 ⇒ fail-closed（禁止回落 ~/.dsh）', async () => {
    await expect(
      materializeMcpCredentials({ presetHome: '  ' }, { env: envFor([{ connectionId: CONN_A, token: 't' }]) }),
    ).rejects.toMatchObject({ code: CREDENTIAL_HOME_MISSING });
  });

  it('跨进程锁被别的写者持有 ⇒ 等锁超时 fail-closed，既有文件字节不变', async () => {
    const home = makeHome();
    await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_A, token: 'tok-a' }]) },
    );
    const before = readFileSync(targetOf(home), 'utf8');

    // 模拟另一个进程持有 lockfile（同目录 mkdir 的原子语义）。
    mkdirSync(lockDirOf(home), { mode: 0o700 });
    try {
      await expect(
        materializeMcpCredentials(
          { presetHome: home },
          { env: envFor([{ connectionId: CONN_B, token: 'tok-b' }]), lockTimeoutMs: 80 },
        ),
      ).rejects.toMatchObject({ code: CREDENTIAL_LOCK_TIMEOUT });
      // 不越过锁硬写：文件还是原来那一份。
      expect(readFileSync(targetOf(home), 'utf8')).toBe(before);
    } finally {
      rmSync(lockDirOf(home), { recursive: true, force: true });
    }
  });

  it('持有者崩溃留下的陈旧锁 ⇒ 按 mtime 阈值回收后写成功', async () => {
    const home = makeHome();
    const warn = captureWarn();
    mkdirSync(lockDirOf(home), { mode: 0o700 });
    const oldSeconds = Date.now() / 1000 - 120;
    utimesSync(lockDirOf(home), oldSeconds, oldSeconds);

    const report = await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_A, token: 'tok-a' }]), onWarn: warn.onWarn },
    );
    expect(report.status).toBe('written');
    expect(parsed(home).refs[`MCP_${CONN_A}`]).toBe('tok-a');
    expect(warn.messages.some((message) => message.includes('陈旧凭据锁'))).toBe(true);
    expect(existsSync(lockDirOf(home))).toBe(false);
  });

  it('并发写后目录内无 tmp / lock 残留，文件 0600、目录 0700', async () => {
    const home = makeHome();
    await Promise.all([
      materializeMcpCredentials({ presetHome: home }, { env: envFor([{ connectionId: CONN_A, token: 'a' }]) }),
      materializeMcpCredentials({ presetHome: home }, { env: envFor([{ connectionId: CONN_B, token: 'b' }]) }),
      materializeMcpCredentials({ presetHome: home }, { env: envFor([{ connectionId: CONN_C, token: 'c' }]) }),
    ]);

    const leftovers = readdirSync(home).filter((name) => name !== CREDENTIALS_FILENAME);
    expect(leftovers).toEqual([]);
    expect(statSync(targetOf(home)).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
  });
});

describe('removeCredentialKey · 键所有权（B39-I02 / #452）', () => {
  it('只删自己那条连接的键，其余键原样保留', async () => {
    const home = makeHome();
    await materializeMcpCredentials(
      { presetHome: home },
      {
        env: envFor([
          { connectionId: CONN_A, token: 'tok-a' },
          { connectionId: CONN_B, token: 'tok-b' },
          { connectionId: CONN_C, token: 'tok-c' },
        ]),
      },
    );
    materializeEchoCredential({ presetHome: home }, { env: { [ECHO_CREDENTIAL_ENV]: 'echo-xxx' } });

    const report = await removeCredentialKey({ presetHome: home }, CONN_B);
    expect(report.status).toBe('removed');
    expect(report.ref).toBe(`MCP_${CONN_B}`);

    const refs = parsed(home).refs;
    expect(Object.keys(refs).sort()).toEqual([ECHO_REF, `MCP_${CONN_A}`, `MCP_${CONN_C}`].sort());
    expect(refs[ECHO_REF]).toBe('echo-xxx');
    expect(refs[`MCP_${CONN_A}`]).toBe('tok-a');
    expect(refs[`MCP_${CONN_C}`]).toBe('tok-c');
  });

  it('幂等：键不存在 / 文件不存在 ⇒ skipped，不创建也不重写', async () => {
    const home = makeHome();
    const none = await removeCredentialKey({ presetHome: home }, CONN_A);
    expect(none.status).toBe('skipped');
    expect(existsSync(targetOf(home))).toBe(false);

    await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_A, token: 'tok-a' }]) },
    );
    const before = readFileSync(targetOf(home), 'utf8');
    const again = await removeCredentialKey({ presetHome: home }, CONN_B);
    expect(again.status).toBe('skipped');
    expect(readFileSync(targetOf(home), 'utf8')).toBe(before);
  });

  it('删到空 ⇒ 仍留可解析文档（refs: {}），不删文件', async () => {
    const home = makeHome();
    await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_A, token: 'tok-a' }]) },
    );
    const report = await removeCredentialKey({ presetHome: home }, CONN_A);
    expect(report.status).toBe('removed');
    expect(existsSync(targetOf(home))).toBe(true);
    const doc = parsed(home);
    expect(doc.version).toBe(1);
    expect(doc.refs).toEqual({});
  });

  it('非法 connectionId ⇒ fail-closed，文件不动', async () => {
    const home = makeHome();
    await materializeMcpCredentials(
      { presetHome: home },
      { env: envFor([{ connectionId: CONN_A, token: 'tok-a' }]) },
    );
    const before = readFileSync(targetOf(home), 'utf8');
    await expect(removeCredentialKey({ presetHome: home }, 'a/b')).rejects.toMatchObject({
      code: CREDENTIAL_INPUT_INVALID,
    });
    expect(readFileSync(targetOf(home), 'utf8')).toBe(before);
  });

  it('并发「删 B」+「写 C」⇒ 两者都不丢（A 始终在）', async () => {
    const home = makeHome();
    await materializeMcpCredentials(
      { presetHome: home },
      {
        env: envFor([
          { connectionId: CONN_A, token: 'tok-a' },
          { connectionId: CONN_B, token: 'tok-b' },
        ]),
      },
    );

    await Promise.all([
      removeCredentialKey({ presetHome: home }, CONN_B),
      materializeMcpCredentials({ presetHome: home }, { env: envFor([{ connectionId: CONN_C, token: 'tok-c' }]) }),
    ]);

    const refs = parsed(home).refs;
    expect(Object.keys(refs).sort()).toEqual([`MCP_${CONN_A}`, `MCP_${CONN_C}`].sort());
    expect(refs[`MCP_${CONN_A}`]).toBe('tok-a');
  });
});
