import zlib from 'zlib';

/** One file to put in a zip: its path and bytes, stored or deflated. */
export interface FakeZipEntry {
  path: string;
  data: Buffer;
  deflate?: boolean;
}

function header(signature: number, fields: (readonly [number, number])[]): Buffer {
  const length = 4 + fields.reduce((sum, [size]) => sum + size, 0);
  const out = Buffer.alloc(length);
  out.writeUInt32LE(signature, 0);
  let at = 4;
  for (const [size, value] of fields) {
    if (size === 2) out.writeUInt16LE(value, at);
    else out.writeUInt32LE(value, at);
    at += size;
  }
  return out;
}

/** A zip as `zip -r` or `ditto -c -k` would make it: local headers, data, a central directory and its end record. No zip64. */
export function makeZip(entries: FakeZipEntry[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const data = entry.deflate ? zlib.deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const crc = zlib.crc32(entry.data);
    const local = header(0x04034b50, [[2, 20], [2, 0], [2, method], [2, 0], [2, 0], [4, crc], [4, data.length], [4, entry.data.length], [2, name.length], [2, 0]]);
    parts.push(local, name, data);
    central.push(header(0x02014b50, [[2, 20], [2, 20], [2, 0], [2, method], [2, 0], [2, 0], [4, crc], [4, data.length], [4, entry.data.length], [2, name.length], [2, 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]), name);
    offset += local.length + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = header(0x06054b50, [[2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, directory.length], [4, offset], [2, 0]]);
  return Buffer.concat([...parts, directory, end]);
}
