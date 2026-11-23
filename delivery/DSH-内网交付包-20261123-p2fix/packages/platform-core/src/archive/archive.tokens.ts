/** 存档模块 DI token（独立文件，避免 module ↔ controller 循环引用）。 */
export const ARCHIVE_INTERNAL_TOKEN = 'ARCHIVE_INTERNAL_TOKEN';

/** 存档存储端口实现（Local / MinIO），由 module 工厂按 config.archive.store.type 选择。 */
export const ARCHIVE_STORE = 'ARCHIVE_STORE';
