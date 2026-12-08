/**
 * B32-I08b-2a · `dsh-session-persistence-nats` 包入口。
 *
 * 保留既有 types/store 导出；一并 re-export 插件面（plugin）、服务装配
 * （persistence）与传输适配（transport）。
 */
export * from './types.js';
export * from './write-store.js';
export * from './read-store.js';
export * from './transport.js';
export * from './persistence.js';
export * from './plugin.js';
