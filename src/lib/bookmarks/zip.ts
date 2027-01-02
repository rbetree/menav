// 极简 ZIP 写入（零依赖、store 不压缩）：本地预览导出配置包时在浏览器内组装，不经网络上传。
type ZipFile = {
  path: string;
  content: string | Uint8Array;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i += 1) {
    crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function createZip(files: ZipFile[], options: { date?: Date } = {}): Uint8Array {
  const encoder = new TextEncoder();
  const dos = toDosDateTime(options.date ?? new Date());
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;

  const writeU16 = (view: DataView, pos: number, value: number): void => {
    view.setUint16(pos, value, true);
  };
  const writeU32 = (view: DataView, pos: number, value: number): void => {
    view.setUint32(pos, value >>> 0, true);
  };

  for (const file of files) {
    const name = encoder.encode(file.path);
    const data = typeof file.content === 'string' ? encoder.encode(file.content) : file.content;
    const crc = crc32(data);

    const local = new Uint8Array(30 + name.length);
    const localView = new DataView(local.buffer);
    writeU32(localView, 0, 0x04034b50);
    writeU16(localView, 4, 20);
    writeU16(localView, 6, 0x0800);
    writeU16(localView, 8, 0);
    writeU16(localView, 10, dos.time);
    writeU16(localView, 12, dos.date);
    writeU32(localView, 14, crc);
    writeU32(localView, 18, data.length);
    writeU32(localView, 22, data.length);
    writeU16(localView, 26, name.length);
    writeU16(localView, 28, 0);
    local.set(name, 30);

    chunks.push(local, data);

    const entry = new Uint8Array(46 + name.length);
    const entryView = new DataView(entry.buffer);
    writeU32(entryView, 0, 0x02014b50);
    writeU16(entryView, 4, 20);
    writeU16(entryView, 6, 20);
    writeU16(entryView, 8, 0x0800);
    writeU16(entryView, 10, 0);
    writeU16(entryView, 12, dos.time);
    writeU16(entryView, 14, dos.date);
    writeU32(entryView, 16, crc);
    writeU32(entryView, 20, data.length);
    writeU32(entryView, 24, data.length);
    writeU16(entryView, 28, name.length);
    writeU16(entryView, 30, 0);
    writeU16(entryView, 32, 0);
    writeU16(entryView, 34, 0);
    writeU16(entryView, 36, 0);
    writeU32(entryView, 38, 0);
    writeU32(entryView, 42, offset);
    entry.set(name, 46);
    central.push(entry);

    offset += local.length + data.length;
  }

  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  writeU32(eocdView, 0, 0x06054b50);
  writeU16(eocdView, 4, 0);
  writeU16(eocdView, 6, 0);
  writeU16(eocdView, 8, files.length);
  writeU16(eocdView, 10, files.length);
  writeU32(eocdView, 12, centralSize);
  writeU32(eocdView, 16, offset);
  writeU16(eocdView, 20, 0);

  const all = [...chunks, ...central, eocd];
  const total = all.reduce((sum, chunk) => sum + chunk.length, 0);
  const output = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of all) {
    output.set(chunk, cursor);
    cursor += chunk.length;
  }
  return output;
}

export { createZip };
export type { ZipFile };
