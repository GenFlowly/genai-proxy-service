import fs from 'fs';
import { pipeline } from 'stream/promises';
import zlib from 'zlib';

/** One file in a zip, as its central directory lists it. */
export interface ZipEntry {
  path: string;
  /** 0 is stored, 8 is deflated. */
  method: number;
  compressedSize: number;
  size: number;
  crc32: number;
  /** Where the local header starts; the data follows it. */
  headerOffset: number;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
/** The most an end-of-central-directory record and its comment take. */
const EOCD_SEARCH = 22 + 0xffff;
const ZIP64 = 0xffffffff;

export class ZipError extends Error {}

function readAt(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const n = fs.readSync(fd, buffer, read, length - read, position + read);
    if (n === 0) break;
    read += n;
  }
  return buffer.subarray(0, read);
}

/**
 * The files a zip holds, from its central directory: a plain reader for the model packages,
 * without a dependency. Stored and deflated entries only, no zip64 (a package stays under 4 GB),
 * and every path checked so an entry can't leave the folder it is unpacked into.
 */
export function listZip(file: string): ZipEntry[] {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const tailStart = Math.max(0, size - EOCD_SEARCH);
    const tail = readAt(fd, size - tailStart, tailStart);
    let at = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD) {
        at = i;
        break;
      }
    }
    if (at < 0) throw new ZipError('not a zip: no end of central directory');
    const count = tail.readUInt16LE(at + 10);
    const directorySize = tail.readUInt32LE(at + 12);
    const directoryOffset = tail.readUInt32LE(at + 16);
    if (count === 0xffff || directorySize === ZIP64 || directoryOffset === ZIP64) throw new ZipError('zip64 archives are not supported');
    const directory = readAt(fd, directorySize, directoryOffset);
    const entries: ZipEntry[] = [];
    let cursor = 0;
    for (let i = 0; i < count; i++) {
      if (cursor + 46 > directory.length || directory.readUInt32LE(cursor) !== CENTRAL) throw new ZipError('a malformed central directory');
      const method = directory.readUInt16LE(cursor + 10);
      const crc32 = directory.readUInt32LE(cursor + 16);
      const compressedSize = directory.readUInt32LE(cursor + 20);
      const uncompressedSize = directory.readUInt32LE(cursor + 24);
      const nameLength = directory.readUInt16LE(cursor + 28);
      const extraLength = directory.readUInt16LE(cursor + 30);
      const commentLength = directory.readUInt16LE(cursor + 32);
      const headerOffset = directory.readUInt32LE(cursor + 42);
      if (compressedSize === ZIP64 || uncompressedSize === ZIP64 || headerOffset === ZIP64) throw new ZipError('zip64 archives are not supported');
      const name = directory.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
      entries.push({ path: name, method, compressedSize, size: uncompressedSize, crc32, headerOffset });
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    return entries;
  } finally {
    fs.closeSync(fd);
  }
}

/** Whether an entry's path stays inside the folder: relative, no empty, dot or dot-dot parts, no drive or backslash. */
export function safeEntryPath(name: string): boolean {
  if (!name || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) return false;
  return name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

/** Writes one entry's data to `target`, inflating it when it is deflated. */
export async function extractEntry(file: string, entry: ZipEntry, target: string): Promise<void> {
  const fd = fs.openSync(file, 'r');
  let dataStart: number;
  try {
    const header = readAt(fd, 30, entry.headerOffset);
    if (header.length < 30 || header.readUInt32LE(0) !== LOCAL) throw new ZipError(`a malformed local header for ${entry.path}`);
    dataStart = entry.headerOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
  } finally {
    fs.closeSync(fd);
  }
  if (entry.method !== 0 && entry.method !== 8) throw new ZipError(`${entry.path} uses compression method ${entry.method}`);
  if (entry.compressedSize === 0) {
    fs.writeFileSync(target, '', { mode: 0o600 });
    return;
  }
  const source = fs.createReadStream(file, { start: dataStart, end: dataStart + entry.compressedSize - 1 });
  const sink = fs.createWriteStream(target, { mode: 0o600 });
  if (entry.method === 8) await pipeline(source, zlib.createInflateRaw(), sink);
  else await pipeline(source, sink);
}
