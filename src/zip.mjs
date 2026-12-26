// Minimal ZIP reader built on node:zlib. Reads stored (method 0) and deflate (method 8)
// entries from an in-memory archive. No ZIP64, no encryption, no multi-disk archives.

import { inflateRawSync } from "node:zlib";

export const DEFAULT_ZIP_LIMITS = Object.freeze({
  maxEntries: 500,
  maxEntryBytes: 10 * 1024 * 1024,
  maxTotalBytes: 24 * 1024 * 1024
});

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;

export class ZipError extends Error {
  constructor(code, message, entry = null) {
    super(message);
    this.name = "ZipError";
    this.code = code;
    this.entry = entry;
  }
}

/** True when the buffer starts with a local file header ("PK\x03\x04"). */
export function looksLikeZip(buffer) {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === LOCAL_SIGNATURE;
}

/**
 * Rejects absolute paths, drive letters, NUL bytes and any ".." segment.
 * Returns the name with forward slashes.
 */
export function safeEntryName(rawName) {
  const name = rawName.replaceAll("\\", "/");
  if (name.includes("\0")) throw new ZipError("unsafe_path", `Entry name contains a NUL byte: ${JSON.stringify(rawName)}`, rawName);
  if (name.startsWith("/") || /^[a-zA-Z]:/.test(name)) {
    throw new ZipError("unsafe_path", `Absolute entry path: ${rawName}`, rawName);
  }
  if (name.split("/").some((segment) => segment === "..")) {
    throw new ZipError("unsafe_path", `Entry path leaves the archive: ${rawName}`, rawName);
  }
  return name;
}

/** Lists central-directory entries without decompressing anything. */
export function listZipEntries(buffer, limits = {}) {
  const { maxEntries } = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const eocd = findEndOfCentralDirectory(buffer);
  const count = buffer.readUInt16LE(eocd + 10);
  const size = buffer.readUInt32LE(eocd + 12);
  const offset = buffer.readUInt32LE(eocd + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) {
    throw new ZipError("unsupported", "ZIP64 archives are not supported");
  }
  if (count > maxEntries) throw new ZipError("too_many_entries", `Archive has ${count} entries; the limit is ${maxEntries}`);
  if (offset + size > eocd) throw new ZipError("corrupt", "Central directory lies outside the archive");

  const entries = [];
  let cursor = offset;
  for (let index = 0; index < count; index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw new ZipError("corrupt", `Central directory entry ${index} is damaged`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const crc32 = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const size = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const nameEnd = cursor + 46 + nameLength;
    if (nameEnd > buffer.length) throw new ZipError("corrupt", `Central directory entry ${index} is truncated`);
    const rawName = buffer.toString("utf8", cursor + 46, nameEnd);
    entries.push({
      name: safeEntryName(rawName),
      directory: rawName.endsWith("/") || rawName.endsWith("\\"),
      encrypted: (flags & 0x1) === 0x1,
      method,
      crc32,
      compressedSize,
      size,
      localOffset
    });
    cursor = nameEnd + extraLength + commentLength;
  }
  return entries;
}

/**
 * Reads the text of every file entry that `accept(name)` allows.
 * Returns [{ name, text, byteLength }]. Sizes are checked before and after inflating.
 */
export function readZipTextEntries(buffer, { accept = () => true, ...limits } = {}) {
  const { maxEntryBytes, maxTotalBytes } = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const files = [];
  let total = 0;
  for (const entry of listZipEntries(buffer, limits)) {
    if (entry.directory || !accept(entry.name)) continue;
    if (entry.encrypted) {
      throw new ZipError(
        "encrypted",
        `${entry.name} is password-protected. Extract the archive with its password first, then pass the folder.`,
        entry.name
      );
    }
    if (entry.size > maxEntryBytes) {
      throw new ZipError("entry_too_large", `${entry.name} is ${entry.size} bytes; the limit is ${maxEntryBytes}`, entry.name);
    }
    total += entry.size;
    if (total > maxTotalBytes) throw new ZipError("archive_too_large", `Selected entries exceed ${maxTotalBytes} bytes`, entry.name);

    const data = inflateEntry(buffer, entry, maxEntryBytes);
    if (data.length !== entry.size) {
      throw new ZipError("corrupt", `${entry.name} inflated to ${data.length} bytes, header says ${entry.size}`, entry.name);
    }
    if (crc32(data) !== entry.crc32) throw new ZipError("corrupt", `${entry.name} failed its CRC-32 check`, entry.name);
    files.push({ name: entry.name, text: data.toString("utf8"), byteLength: data.length });
  }
  return files;
}

function findEndOfCentralDirectory(buffer) {
  if (buffer.length < EOCD_MIN_SIZE) throw new ZipError("not_zip", "File is too small to be a ZIP archive");
  const stop = Math.max(0, buffer.length - EOCD_MIN_SIZE - MAX_COMMENT_SIZE);
  for (let position = buffer.length - EOCD_MIN_SIZE; position >= stop; position -= 1) {
    if (buffer.readUInt32LE(position) === EOCD_SIGNATURE) return position;
  }
  throw new ZipError("not_zip", "End of central directory record not found");
}

function inflateEntry(buffer, entry, maxEntryBytes) {
  const local = entry.localOffset;
  if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== LOCAL_SIGNATURE) {
    throw new ZipError("corrupt", `Local header of ${entry.name} is damaged`, entry.name);
  }
  const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
  const end = start + entry.compressedSize;
  if (end > buffer.length) throw new ZipError("corrupt", `${entry.name} runs past the end of the archive`, entry.name);
  const raw = buffer.subarray(start, end);
  if (entry.method === 0) return raw;
  if (entry.method === 8) {
    try {
      return inflateRawSync(raw, { maxOutputLength: maxEntryBytes + 1 });
    } catch (error) {
      throw new ZipError("corrupt", `${entry.name} could not be inflated: ${error.message}`, entry.name);
    }
  }
  throw new ZipError("unsupported", `${entry.name} uses compression method ${entry.method}; only stored and deflate are read`, entry.name);
}

let crcTable = null;

/** CRC-32 (IEEE 802.3), as stored in ZIP headers. */
export function crc32(data) {
  crcTable ??= Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  let crc = 0xffffffff;
  for (const byte of data) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
