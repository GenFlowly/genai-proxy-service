/*
 * Writes a zip of whole files, stored (ONNX weights hardly compress), the way the Mac app's zip
 * reader (src/search/download/zip.ts) reads it: local headers, the data, a central directory and
 * its end record. No zip64, so a package stays under 4 GB.
 */
/* global Buffer */
import fs from 'fs';
import zlib from 'zlib';

function header(signature, fields) {
  const out = Buffer.alloc(4 + fields.reduce((sum, [size]) => sum + size, 0));
  out.writeUInt32LE(signature, 0);
  let at = 4;
  for (const [size, value] of fields) {
    if (size === 2) out.writeUInt16LE(value, at);
    else out.writeUInt32LE(value, at);
    at += size;
  }
  return out;
}

function crc32Of(file) {
  let crc = 0;
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.alloc(1 << 20);
  try {
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      crc = zlib.crc32(buffer.subarray(0, read), crc);
    }
  } finally {
    fs.closeSync(fd);
  }
  return crc >>> 0;
}

/** Writes `entries` ([{ path, file }], paths with forward slashes) into `zipPath`; the zip's size. */
export function writeZip(zipPath, entries) {
  const out = fs.openSync(zipPath, 'w');
  const central = [];
  let offset = 0;
  const put = (buffer) => {
    fs.writeSync(out, buffer);
    offset += buffer.length;
  };
  try {
    for (const entry of entries) {
      const name = Buffer.from(entry.path, 'utf8');
      const size = fs.statSync(entry.file).size;
      if (size >= 0xffffffff) throw new Error(`${entry.path} is too large for a plain zip`);
      const crc = crc32Of(entry.file);
      const start = offset;
      put(header(0x04034b50, [[2, 20], [2, 0], [2, 0], [2, 0], [2, 0], [4, crc], [4, size], [4, size], [2, name.length], [2, 0]]));
      put(name);
      const fd = fs.openSync(entry.file, 'r');
      const buffer = Buffer.alloc(1 << 20);
      try {
        for (;;) {
          const read = fs.readSync(fd, buffer, 0, buffer.length, null);
          if (read === 0) break;
          put(buffer.subarray(0, read));
        }
      } finally {
        fs.closeSync(fd);
      }
      central.push(header(0x02014b50, [[2, 20], [2, 20], [2, 0], [2, 0], [2, 0], [2, 0], [4, crc], [4, size], [4, size], [2, name.length], [2, 0], [2, 0], [2, 0], [2, 0], [4, 0], [4, start]]), name);
    }
    const directoryStart = offset;
    for (const part of central) put(part);
    put(header(0x06054b50, [[2, 0], [2, 0], [2, entries.length], [2, entries.length], [4, offset - directoryStart], [4, directoryStart], [2, 0]]));
  } finally {
    fs.closeSync(out);
  }
  return offset;
}
