// Minimal ZIP reader for browser-side .pop/.zip extraction.
// Supports stored (method 0) and deflate (method 8) entries, ZIP64 central
// directory data, CRC-32 validation, and ignores ZIP encryption.

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

const MAX_ENTRY_SIZE = 128 * 1024 * 1024;
const MAX_TOTAL_SIZE = 256 * 1024 * 1024;
const utf8Fatal = new TextDecoder('utf-8', { fatal: true });
const utf8Loose = new TextDecoder('utf-8');

let crcTable = null;

function getCrcTable() {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; ++i) {
      let c = i;
      for (let k = 0; k < 8; ++k) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[i] = c >>> 0;
    }
  }
  return crcTable;
}

function crc32(bytes) {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; ++i) {
    crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function readU64(view, offset, context) {
  if (typeof DataView.prototype.getBigUint64 !== 'function') {
    throw new Error('This browser cannot read ZIP64 archives.');
  }
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`${context} is too large to process in the browser.`);
  }
  return Number(value);
}

function decodeName(bytes, flags) {
  if ((flags & 0x0800) !== 0) {
    return utf8Loose.decode(bytes);
  }
  try {
    return utf8Fatal.decode(bytes);
  } catch {
    return utf8Loose.decode(bytes);
  }
}

export function looksLikeZip(bytes) {
  if (!bytes || bytes.length < 4) {
    return false;
  }
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[2] === 0x05 && bytes[3] === 0x06) ||
      (bytes[2] === 0x07 && bytes[3] === 0x08))
  );
}

export function normalizeArchivePath(name) {
  if (typeof name !== 'string' || !name) {
    return null;
  }
  const parts = [];
  for (const rawPart of name.replace(/\\/g, '/').split('/')) {
    if (!rawPart || rawPart === '.') {
      continue;
    }
    if (rawPart === '..') {
      return null;
    }
    for (let i = 0; i < rawPart.length; ++i) {
      const code = rawPart.charCodeAt(i);
      if (code < 0x20 || rawPart[i] === ':') {
        return null;
      }
    }
    parts.push(rawPart);
  }
  if (parts.length === 0) {
    return null;
  }
  const path = parts.join('/');
  return path.length <= 512 ? path : null;
}

export function isJunkArchivePath(path) {
  const parts = path.split('/');
  const base = parts[parts.length - 1];
  return (
    parts.includes('__MACOSX') ||
    base === '.DS_Store' ||
    base === 'Thumbs.db' ||
    base.startsWith('._')
  );
}

// Mirrors the validation in src/loadBin.cpp so we can choose a real ROM entry
// out of an archive without changing the machine state.
export function isValidPokittoBin(bytes) {
  if (!bytes || bytes.length < 8) {
    return false;
  }
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let cursor = 0;
  while (cursor + 8 <= data.length) {
    const view = new DataView(data.buffer, data.byteOffset + cursor, 8);
    const id = view.getUint32(0, true);
    const size = view.getUint32(4, true);
    if (id > 0x10000000) {
      return true;
    }
    cursor += 8;
    if (size > data.length - cursor) {
      return false;
    }
    cursor += size;
  }
  return false;
}

export async function inflateRaw(compressed) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This browser cannot decompress ZIP archives (DecompressionStream is unavailable).'
    );
  }
  let decompressor;
  try {
    decompressor = new DecompressionStream('deflate-raw');
  } catch {
    throw new Error(
      'This browser cannot decompress deflate streams (DecompressionStream("deflate-raw") is unavailable).'
    );
  }
  const stream = new Blob([compressed]).stream().pipeThrough(decompressor);
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function findEndOfCentralDirectory(view, byteLength) {
  const min = Math.max(0, byteLength - 22 - 0xffff);
  for (let pos = byteLength - 22; pos >= min; --pos) {
    if (view.getUint32(pos, true) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = view.getUint16(pos + 20, true);
    if (pos + 22 + commentLength === byteLength) {
      return pos;
    }
  }
  for (let pos = byteLength - 22; pos >= min; --pos) {
    if (view.getUint32(pos, true) === EOCD_SIGNATURE) {
      return pos;
    }
  }
  return -1;
}

function readZip64EndOfCentralDirectory(view, eocdPos) {
  const locatorPos = eocdPos - 20;
  if (locatorPos < 0 || view.getUint32(locatorPos, true) !== ZIP64_LOCATOR_SIGNATURE) {
    throw new Error('ZIP64 archive is missing its end-of-central-directory locator.');
  }
  const zip64Pos = readU64(view, locatorPos + 8, 'ZIP64 central directory offset');
  if (
    zip64Pos < 0 ||
    zip64Pos + 56 > view.byteLength ||
    view.getUint32(zip64Pos, true) !== ZIP64_EOCD_SIGNATURE
  ) {
    throw new Error('ZIP64 archive has an invalid end-of-central-directory record.');
  }
  return {
    entries: readU64(view, zip64Pos + 32, 'ZIP64 entry count'),
    cdSize: readU64(view, zip64Pos + 40, 'ZIP64 central directory size'),
    cdOffset: readU64(view, zip64Pos + 48, 'ZIP64 central directory offset'),
  };
}

function parseZip64Extra(extra, entry) {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const id = extra[pos] | (extra[pos + 1] << 8);
    const size = extra[pos + 2] | (extra[pos + 3] << 8);
    const start = pos + 4;
    const end = start + size;
    if (end > extra.length) {
      break;
    }
    if (id === 0x0001) {
      let cursor = start;
      const readField = (label) => {
        if (cursor + 8 > end) {
          throw new Error(`Truncated ZIP64 extra field for "${entry.name}".`);
        }
        const view = new DataView(extra.buffer, extra.byteOffset + cursor, 8);
        const value = readU64(view, 0, `ZIP64 ${label} for "${entry.name}"`);
        cursor += 8;
        return value;
      };
      if (entry.uncompressedSize === 0xffffffff) {
        entry.uncompressedSize = readField('uncompressed size');
      }
      if (entry.compressedSize === 0xffffffff) {
        entry.compressedSize = readField('compressed size');
      }
      if (entry.localHeaderOffset === 0xffffffff) {
        entry.localHeaderOffset = readField('local header offset');
      }
      if (entry.diskStart === 0xffff && cursor + 4 <= end) {
        const diskView = new DataView(extra.buffer, extra.byteOffset + cursor, 4);
        entry.diskStart = diskView.getUint32(0, true);
      }
      break;
    }
    pos = end;
  }
}

export async function readZip(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!data.length) {
    throw new Error('The archive is empty.');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const eocdPos = findEndOfCentralDirectory(view, data.byteLength);
  if (eocdPos < 0) {
    throw new Error('Not a valid ZIP archive (missing end-of-central-directory record).');
  }

  const diskNumber = view.getUint16(eocdPos + 4, true);
  const cdDisk = view.getUint16(eocdPos + 6, true);
  let entryCount = view.getUint16(eocdPos + 10, true);
  let cdSize = view.getUint32(eocdPos + 12, true);
  let cdOffset = view.getUint32(eocdPos + 16, true);

  if (
    entryCount === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    diskNumber === 0xffff ||
    cdDisk === 0xffff
  ) {
    const zip64 = readZip64EndOfCentralDirectory(view, eocdPos);
    entryCount = zip64.entries;
    cdSize = zip64.cdSize;
    cdOffset = zip64.cdOffset;
  }

  if (diskNumber !== 0 || cdDisk !== 0) {
    throw new Error('Multi-part ZIP archives are not supported.');
  }
  if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > data.byteLength) {
    throw new Error('ZIP central directory is out of bounds.');
  }

  const centralEntries = [];
  let cursor = cdOffset;
  const centralEnd = cdOffset + cdSize;
  for (let index = 0; index < entryCount; ++index) {
    if (cursor + 46 > centralEnd) {
      throw new Error('ZIP central directory is truncated.');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw new Error('ZIP central directory has an invalid entry signature.');
    }

    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const externalAttrs = view.getUint32(cursor + 38, true);

    const nameStart = cursor + 46;
    const extraStart = nameStart + nameLength;
    const commentStart = extraStart + extraLength;
    const nextCursor = commentStart + commentLength;
    if (nextCursor > centralEnd) {
      throw new Error('ZIP central directory entry is truncated.');
    }

    const name = decodeName(data.subarray(nameStart, extraStart), flags);
    const entry = {
      name,
      flags,
      method,
      expectedCrc,
      compressedSize: view.getUint32(cursor + 20, true),
      uncompressedSize: view.getUint32(cursor + 24, true),
      localHeaderOffset: view.getUint32(cursor + 42, true),
      diskStart,
      externalAttrs,
      isDirectory: name.endsWith('/') || ((externalAttrs >>> 16) & 0xf000) === 0x4000,
    };

    if (
      entry.compressedSize === 0xffffffff ||
      entry.uncompressedSize === 0xffffffff ||
      entry.localHeaderOffset === 0xffffffff ||
      entry.diskStart === 0xffff
    ) {
      parseZip64Extra(data.subarray(extraStart, commentStart), entry);
    }

    centralEntries.push(entry);
    cursor = nextCursor;
  }

  const entries = [];
  let totalSize = 0;

  for (const entry of centralEntries) {
    const path = entry.name;
    if (entry.flags & 0x0001) {
      throw new Error(`Archive entry "${path}" is password-protected and cannot be loaded.`);
    }
    if (entry.diskStart !== 0) {
      throw new Error('Multi-part ZIP archives are not supported.');
    }

    if (entry.isDirectory) {
      entries.push({ path, isDirectory: true, data: new Uint8Array(0) });
      continue;
    }

    if (entry.uncompressedSize > MAX_ENTRY_SIZE) {
      throw new Error(`Archive entry "${path}" is too large (${entry.uncompressedSize} bytes).`);
    }
    if (entry.compressedSize < 0 || entry.compressedSize > data.byteLength) {
      throw new Error(`Archive entry "${path}" has an invalid compressed size.`);
    }
    if (entry.localHeaderOffset < 0 || entry.localHeaderOffset + 30 > data.byteLength) {
      throw new Error(`Archive entry "${path}" has an invalid local header offset.`);
    }
    if (view.getUint32(entry.localHeaderOffset, true) !== LOCAL_SIGNATURE) {
      throw new Error(`Archive entry "${path}" has an invalid local header.`);
    }

    const localNameLength = view.getUint16(entry.localHeaderOffset + 26, true);
    const localExtraLength = view.getUint16(entry.localHeaderOffset + 28, true);
    const dataOffset = entry.localHeaderOffset + 30 + localNameLength + localExtraLength;
    if (dataOffset < 0 || dataOffset + entry.compressedSize > data.byteLength) {
      throw new Error(`Archive entry "${path}" data is out of bounds.`);
    }

    const compressed = data.subarray(dataOffset, dataOffset + entry.compressedSize);
    let output;
    if (entry.method === 0) {
      output = compressed.slice();
    } else if (entry.method === 8) {
      if (entry.compressedSize === 0 && entry.uncompressedSize === 0) {
        output = new Uint8Array(0);
      } else {
        try {
          output = await inflateRaw(compressed);
        } catch (err) {
          const message = err && err.message ? err.message : String(err);
          throw new Error(`Could not decompress "${path}": ${message}`);
        }
      }
    } else {
      throw new Error(
        `Archive entry "${path}" uses unsupported compression method ${entry.method}. ` +
          'Re-save the archive as a standard ZIP (deflate or stored).'
      );
    }

    if (output.length !== entry.uncompressedSize) {
      throw new Error(
        `Archive entry "${path}" has unexpected size ${output.length} (expected ${entry.uncompressedSize}).`
      );
    }
    if (crc32(output) !== entry.expectedCrc) {
      throw new Error(`Archive entry "${path}" failed its CRC-32 integrity check.`);
    }

    totalSize += output.length;
    if (totalSize > MAX_TOTAL_SIZE) {
      throw new Error('The archive expands to too much data to load.');
    }

    entries.push({ path, isDirectory: false, data: output });
  }

  return entries;
}
