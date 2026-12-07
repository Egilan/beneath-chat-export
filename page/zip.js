/**
 * ZIP writer: CRC-32, local headers, central directory, UTF-8 names. Entries are deflated with
 * CompressionStream('deflate-raw') and stored when deflate does not make them smaller.
 * No ZIP64, no dependencies. Works in browsers and Node 22.
 */

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const VERSION = 20;
const FLAG_UTF8 = 0x0800;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const LOCAL_HEADER_SIZE = 30;
const CENTRAL_HEADER_SIZE = 46;
const END_RECORD_SIZE = 22;
const MAX_ENTRIES = 0xffff;
const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffff;
const DOS_MIN_YEAR = 1980;
const DOS_MAX_YEAR = 2107;

const CRC_TABLE = buildCrcTable();

function buildCrcTable() {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  return table;
}

/**
 * CRC-32 (polynomial 0xEDB88320) of a byte array.
 * @param {Uint8Array} bytes
 * @returns {number} Unsigned 32-bit CRC.
 */
export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), DOS_MIN_YEAR), DOS_MAX_YEAR);
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - DOS_MIN_YEAR) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function checkName(name) {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('ZipWriter: name must be a non-empty string');
  }
  if (name.startsWith('/') || name.includes('..') || name.includes('\\')) {
    throw new Error(`ZipWriter: invalid entry name "${name}"`);
  }
}

/**
 * Deflates bytes (raw deflate, ZIP method 8). Keeps them unchanged (method 0) when deflate is not smaller.
 * @param {Uint8Array} bytes
 * @returns {Promise<{ method: number, payload: Uint8Array }>}
 */
async function compressEntry(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  const deflated = new Uint8Array(await new Response(stream).arrayBuffer());
  if (deflated.length < bytes.length) return { method: METHOD_DEFLATE, payload: deflated };
  return { method: METHOD_STORED, payload: bytes };
}

/**
 * Collects entries and writes them out as one ZIP Blob.
 */
export class ZipWriter {
  #dos;
  #encoder = new TextEncoder();
  #names = new Set();
  #parts = [];
  #centralHeaders = [];
  #centralSize = 0;
  #offset = 0;

  /**
   * @param {{ date?: Date }} [options] Modification time for all entries, in local time. Defaults to now.
   */
  constructor({ date = new Date() } = {}) {
    if (Number.isNaN(date.getTime())) {
      throw new TypeError('ZipWriter: invalid date');
    }
    this.#dos = dosDateTime(date);
  }

  /**
   * Adds an entry, deflated when that makes it smaller. Strings are UTF-8 encoded. Do not modify `data` after
   * calling this. The name is reserved when the call starts, so two adds of one name cannot both succeed.
   * @param {string} name Path inside the archive, e.g. "conversations/<uuid>.json".
   * @param {Uint8Array | string} data
   * @returns {Promise<void>}
   */
  async add(name, data) {
    checkName(name);
    if (this.#names.has(name)) {
      throw new Error(`ZipWriter: duplicate entry "${name}"`);
    }
    if (this.#names.size >= MAX_ENTRIES) {
      throw new Error('ZipWriter: too many entries (max 65535)');
    }
    const bytes = typeof data === 'string' ? this.#encoder.encode(data) : data;
    if (!(bytes instanceof Uint8Array)) {
      throw new TypeError('ZipWriter: data must be a Uint8Array or a string');
    }
    const nameBytes = this.#encoder.encode(name);
    if (nameBytes.length > MAX_UINT16) {
      throw new Error('ZipWriter: entry name is longer than 65535 bytes');
    }
    this.#names.add(name);
    try {
      const { method, payload } = await compressEntry(bytes);
      this.#commit(nameBytes, { method, payload, size: bytes.length, crc: crc32(bytes) });
    } catch (error) {
      this.#names.delete(name);
      throw error;
    }
  }

  #commit(nameBytes, { method, payload, size, crc }) {
    const compressedSize = payload.length;
    const localLength = LOCAL_HEADER_SIZE + nameBytes.length;
    const centralLength = CENTRAL_HEADER_SIZE + nameBytes.length;
    const offset = this.#offset;
    const end = offset + localLength + compressedSize;
    if (end + this.#centralSize + centralLength + END_RECORD_SIZE > MAX_UINT32) {
      throw new Error('ZipWriter: archive would exceed 4 GiB (ZIP64 is not supported)');
    }

    const local = new Uint8Array(localLength);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, SIG_LOCAL, true);
    lv.setUint16(4, VERSION, true);
    lv.setUint16(6, FLAG_UTF8, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, this.#dos.time, true);
    lv.setUint16(12, this.#dos.date, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, compressedSize, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, LOCAL_HEADER_SIZE);

    const central = new Uint8Array(centralLength);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, SIG_CENTRAL, true);
    cv.setUint16(4, VERSION, true);
    cv.setUint16(6, VERSION, true);
    cv.setUint16(8, FLAG_UTF8, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, this.#dos.time, true);
    cv.setUint16(14, this.#dos.date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, compressedSize, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, CENTRAL_HEADER_SIZE);

    this.#parts.push(local, payload);
    this.#centralHeaders.push(central);
    this.#centralSize += centralLength;
    this.#offset = end;
  }

  /**
   * Builds the archive as a Blob made of parts. Can be called more than once.
   * @returns {Blob} Blob of type application/zip.
   */
  toBlob() {
    const count = this.#centralHeaders.length;
    const end = new Uint8Array(END_RECORD_SIZE);
    const ev = new DataView(end.buffer);
    ev.setUint32(0, SIG_END, true);
    ev.setUint16(8, count, true);
    ev.setUint16(10, count, true);
    ev.setUint32(12, this.#centralSize, true);
    ev.setUint32(16, this.#offset, true);
    return new Blob([...this.#parts, ...this.#centralHeaders, end], { type: 'application/zip' });
  }
}
