/**
 * 23 批 · k3s 可用集 initContainer 脚本：幂等确保 NATS JetStream 流 DSH_SESSIONS 存在。
 * 根因：platform-core C7 nats-source 从不建流，流缺失时启动 fail-closed（21 批实测）。
 * 用法（镜像内）：node /app/ensure-nats-stream.mjs；env NATS_URL（默认 nats://127.0.0.1:4222）。
 */
import { createRequire } from 'node:module';
const require = createRequire('/app/package.json');
const { connect } = require('nats');

const url = process.env.NATS_URL || 'nats://127.0.0.1:4222';
const stream = process.env.NATS_STREAM || 'DSH_SESSIONS';
const subject = process.env.NATS_SUBJECT || 'dsh.session.>';

let nc;
for (let attempt = 1; attempt <= 30; attempt++) {
  try {
    nc = await connect({ servers: url, maxReconnectAttempts: 1 });
    break;
  } catch (e) {
    if (attempt === 30) throw e;
    await new Promise((r) => setTimeout(r, 2000));
  }
}
const jsm = await nc.jetstreamManager();
try {
  await jsm.streams.info(stream);
  console.log(`[ensure-stream] ${stream} 已存在，跳过创建`);
} catch {
  await jsm.streams.add({ name: stream, subjects: [subject], storage: 'file', retention: 'limits' });
  console.log(`[ensure-stream] ${stream} 创建完成 subjects=${subject}`);
}
await nc.close();
process.exit(0);
