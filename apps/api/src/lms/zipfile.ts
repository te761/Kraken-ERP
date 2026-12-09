/**
 * ZIP-Archiv direkt aus einer Datei lesen: erst nur das Inhaltsverzeichnis, dann Datei für Datei entpacken.
 * So liegt nie das ganze Paket (bis 1 GB) samt allen entpackten Dateien (bis 2 GB) gleichzeitig im Speicher,
 * sondern höchstens eine Datei. Entpackt wird im Thread-Pool von zlib – die Ereignisschleife bleibt frei.
 *
 * Unterstützt: „stored“ (0) und „deflate“ (8), ZIP64, Namen in UTF-8 (Bit 11) oder sonst wie fflate als Latin-1.
 * Verschlüsselte Einträge und andere Verfahren werden abgelehnt. Größe und CRC jeder Datei werden geprüft –
 * eine Datei, die sich größer entpackt als im Inhaltsverzeichnis angegeben, bricht sofort ab (Zip-Bomben).
 */
import { open, type FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';

const inflate = promisify(inflateRaw) as (buf: Buffer, opts: { maxOutputLength: number }) => Promise<Buffer>;

export class ZipError extends Error {}

export interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc: number;
  /** komprimierte Größe */
  size: number;
  /** entpackte Größe laut Inhaltsverzeichnis */
  originalSize: number;
  /** Lage des lokalen Kopfes */
  offset: number;
}

const EOCD = 0x06054b50;
const EOCD64 = 0x06064b50;
const EOCD64_LOCATOR = 0x07064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

export class ZipFile {
  private constructor(
    private readonly fh: FileHandle,
    readonly fileSize: number,
    readonly entries: ZipEntry[],
  ) {}

  /** Öffnet das Archiv und liest das Inhaltsverzeichnis (höchstens maxEntries Einträge). */
  static async open(path: string, maxEntries: number): Promise<ZipFile> {
    const fh = await open(path, 'r');
    try {
      const { size } = await fh.stat();
      const entries = await readDirectory(fh, size, maxEntries);
      return new ZipFile(fh, size, entries);
    } catch (err) {
      await fh.close();
      throw err;
    }
  }

  async close() {
    await this.fh.close();
  }

  /** Entpackt einen Eintrag; prüft Größe und CRC. */
  async read(e: ZipEntry): Promise<Buffer> {
    if (e.flags & 1) throw new ZipError(`verschlüsselt: ${e.name}`);
    const head = await readAt(this.fh, e.offset, 30, this.fileSize);
    if (head.readUInt32LE(0) !== LOCAL) throw new ZipError(`kein lokaler Kopf: ${e.name}`);
    const start = e.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    const raw = await readAt(this.fh, start, e.size, this.fileSize);
    let data: Buffer;
    if (e.method === 0) {
      data = raw;
    } else if (e.method === 8) {
      try {
        // eine Byte Spielraum: so fällt auf, wenn die Datei größer ist als angegeben, ohne sie ganz zu entpacken
        data = await inflate(raw, { maxOutputLength: e.originalSize + 1 });
      } catch {
        throw new ZipError(`beschädigt oder größer als angegeben: ${e.name}`);
      }
    } else {
      throw new ZipError(`Verfahren ${e.method} nicht unterstützt: ${e.name}`);
    }
    if (data.length !== e.originalSize) throw new ZipError(`Größe stimmt nicht: ${e.name}`);
    if (crc32(data) >>> 0 !== e.crc) throw new ZipError(`Prüfsumme stimmt nicht: ${e.name}`);
    return data;
  }
}

async function readAt(fh: FileHandle, pos: number, length: number, fileSize: number) {
  if (pos < 0 || length < 0 || pos + length > fileSize) throw new ZipError('Verweis hinter das Dateiende');
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, pos + done);
    if (!bytesRead) throw new ZipError('Datei zu kurz');
    done += bytesRead;
  }
  return buf;
}

async function readDirectory(fh: FileHandle, fileSize: number, maxEntries: number): Promise<ZipEntry[]> {
  // Ende des Inhaltsverzeichnisses: 22 Byte plus Kommentar (höchstens 65 535 Byte)
  const tailLen = Math.min(fileSize, 22 + 0xffff);
  const tail = await readAt(fh, fileSize - tailLen, tailLen, fileSize);
  let at = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new ZipError('Ende des Inhaltsverzeichnisses fehlt');
  let count = tail.readUInt16LE(at + 10);
  let dirSize = tail.readUInt32LE(at + 12);
  let dirOffset = tail.readUInt32LE(at + 16);
  if (count === 0xffff || dirSize === 0xffffffff || dirOffset === 0xffffffff) {
    const locPos = fileSize - tailLen + at - 20;
    const loc = await readAt(fh, locPos, 20, fileSize);
    if (loc.readUInt32LE(0) !== EOCD64_LOCATOR) throw new ZipError('ZIP64-Verweis fehlt');
    const end64 = await readAt(fh, Number(loc.readBigUInt64LE(8)), 56, fileSize);
    if (end64.readUInt32LE(0) !== EOCD64) throw new ZipError('ZIP64-Ende fehlt');
    count = Number(end64.readBigUInt64LE(32));
    dirSize = Number(end64.readBigUInt64LE(40));
    dirOffset = Number(end64.readBigUInt64LE(48));
  }
  if (count > maxEntries) throw new TooManyEntries();
  const dir = await readAt(fh, dirOffset, dirSize, fileSize);
  const entries: ZipEntry[] = [];
  let p = 0;
  for (let n = 0; n < count; n++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== CENTRAL) throw new ZipError('Inhaltsverzeichnis beschädigt');
    const flags = dir.readUInt16LE(p + 8);
    const nameLen = dir.readUInt16LE(p + 28);
    const extraLen = dir.readUInt16LE(p + 30);
    const commentLen = dir.readUInt16LE(p + 32);
    if (p + 46 + nameLen + extraLen > dir.length) throw new ZipError('Inhaltsverzeichnis beschädigt');
    const nameBuf = dir.subarray(p + 46, p + 46 + nameLen);
    const e: ZipEntry = {
      name: nameBuf.toString(flags & 0x800 ? 'utf8' : 'latin1'),
      method: dir.readUInt16LE(p + 10),
      flags,
      crc: dir.readUInt32LE(p + 16),
      size: dir.readUInt32LE(p + 20),
      originalSize: dir.readUInt32LE(p + 24),
      offset: dir.readUInt32LE(p + 42),
    };
    // ZIP64: die großen Werte stehen im Zusatzfeld 0x0001, in dieser Reihenfolge und nur die mit 0xFFFFFFFF
    if (e.size === 0xffffffff || e.originalSize === 0xffffffff || e.offset === 0xffffffff) {
      const extra = dir.subarray(p + 46 + nameLen, p + 46 + nameLen + extraLen);
      for (let x = 0; x + 4 <= extra.length; ) {
        const id = extra.readUInt16LE(x);
        const len = extra.readUInt16LE(x + 2);
        if (id === 1) {
          let q = x + 4;
          const next = () => {
            if (q + 8 > x + 4 + len) throw new ZipError('ZIP64-Angaben unvollständig');
            const v = Number(extra.readBigUInt64LE(q));
            q += 8;
            return v;
          };
          if (e.originalSize === 0xffffffff) e.originalSize = next();
          if (e.size === 0xffffffff) e.size = next();
          if (e.offset === 0xffffffff) e.offset = next();
          break;
        }
        x += 4 + len;
      }
    }
    entries.push(e);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export class TooManyEntries extends ZipError {}
