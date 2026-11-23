/**
 * 最小 ustar tar 编解码（Node 内置能力，无三方依赖）。
 * 段 1 本地归档条目数与体积可控，按 Buffer 聚合；段 2 接对象存储时再改流式分块上传。
 */

export interface TarEntry {
  /** 归档内 POSIX 相对路径。 */
  name: string;
  content: Buffer;
}

const BLOCK = 512;

function octalField(value: number, width: number): string {
  // tar 头部：N 位八进制数字 + NUL（最后一位留作结束符）。
  const digits = width - 1;
  const text = value.toString(8).padStart(digits, '0');
  return `${text.slice(-digits)}\0`;
}

function setString(block: Buffer, offset: number, length: number, text: string): void {
  const buf = Buffer.from(text.slice(0, length), 'utf8');
  buf.copy(block, offset);
}

/** 打包为 ustar 格式 Buffer（末尾两块零记录）。 */
export function packTar(entries: TarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(BLOCK, 0);
    setString(header, 0, 100, entry.name);
    setString(header, 100, 8, '0000644');
    setString(header, 108, 8, '0000000');
    setString(header, 116, 8, '0000000');
    header.write(octalField(entry.content.length, 12), 124, 12, 'utf8');
    header.write(octalField(0, 12), 136, 12, 'utf8');
    header[156] = 0x30; // typeflag '0' regular file
    setString(header, 257, 6, 'ustar');
    header[263] = 0x30;
    header[264] = 0x30;

    // 校验和：先填空格，求和后写回 6 位八进制 + NUL + 空格。
    header.fill(0x20, 148, 156);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    const checksumText = checksum.toString(8).padStart(6, '0');
    header.write(checksumText, 148, 6, 'utf8');
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    chunks.push(entry.content);
    const pad = (BLOCK - (entry.content.length % BLOCK)) % BLOCK;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(BLOCK, 0), Buffer.alloc(BLOCK, 0));
  return Buffer.concat(chunks);
}

/** 解析 ustar Buffer；跳过目录项/链接项，仅还原普通文件。 */
export function unpackTar(payload: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + BLOCK <= payload.length) {
    const header = payload.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break;

    const name = readField(header, 0, 100);
    const prefix = readField(header, 345, 155);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const sizeText = readField(header, 124, 12).replace(/\0/g, '').trim();
    const size = sizeText ? parseInt(sizeText, 8) : 0;

    offset += BLOCK;
    if (typeflag === '0' || typeflag === '\0') {
      const content = payload.subarray(offset, offset + size);
      entries.push({ name: prefix ? `${prefix}/${name}` : name, content: Buffer.from(content) });
    }
    offset += size;
    offset += (BLOCK - (size % BLOCK)) % BLOCK;
  }
  return entries;
}

function readField(block: Buffer, offset: number, length: number): string {
  return block.subarray(offset, offset + length).toString('utf8').replace(/\0.*$/u, '');
}
