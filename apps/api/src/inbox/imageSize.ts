/**
 * Bildgröße aus dem Dateikopf (ohne das Bild zu entpacken) – für die Prüfung vor der Texterkennung.
 * Ein winziges PNG kann „40 000 × 40 000 Pixel“ ankündigen und beim Entpacken Gigabyte belegen („Dekompressionsbombe“);
 * die Größe steht aber im Kopf. Erkannt werden nur die Formate, die wir als Beleg annehmen (PNG, JPEG, BMP, WebP, TIFF);
 * alles andere – auch Formate, die die Texterkennung sonst noch lesen würde – gilt als unbekannt (null).
 */
export interface ImageSize {
  width: number;
  height: number;
  format: 'png' | 'jpeg' | 'bmp' | 'webp' | 'tiff';
}

const be16 = (b: Buffer, o: number) => b.readUInt16BE(o);

export function imageSize(b: Buffer): ImageSize | null {
  try {
    if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a && b.toString('latin1', 12, 16) === 'IHDR') {
      return { format: 'png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    }
    if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) return jpeg(b);
    if (b.length >= 26 && b.toString('latin1', 0, 2) === 'BM') {
      const dib = b.readUInt32LE(14);
      if (dib === 12) return { format: 'bmp', width: b.readUInt16LE(18), height: b.readUInt16LE(20) };
      if (dib >= 40) return { format: 'bmp', width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) };
      return null;
    }
    if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return webp(b);
    if (b.length >= 8 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0 && b[3] === 0x2a))) return tiff(b);
  } catch {
    /* Kopf abgeschnitten oder fehlerhaft */
  }
  return null;
}

function jpeg(b: Buffer): ImageSize | null {
  let p = 2;
  for (let n = 0; n < 4096 && p + 4 <= b.length; n++) {
    if (b[p] !== 0xff) { p++; continue; }
    const m = b[p + 1];
    if (m === 0xff) { p++; continue; }
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { p += 2; continue; }
    const len = be16(b, p + 2);
    // Start-of-Frame (ohne DHT 0xC4, JPG 0xC8, DAC 0xCC)
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { format: 'jpeg', height: be16(b, p + 5), width: be16(b, p + 7) };
    if (len < 2) return null;
    p += 2 + len;
  }
  return null;
}

function webp(b: Buffer): ImageSize | null {
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8 ') return { format: 'webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L') {
    const [b0, b1, b2, b3] = [b[21], b[22], b[23], b[24]];
    return { format: 'webp', width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
  }
  if (kind === 'VP8X') return { format: 'webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  return null;
}

function tiff(b: Buffer): ImageSize | null {
  const le = b[0] === 0x49;
  const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
  const ifd = u32(4);
  const count = u16(ifd);
  let width = 0;
  let height = 0;
  for (let i = 0; i < Math.min(count, 256); i++) {
    const e = ifd + 2 + i * 12;
    const tag = u16(e);
    if (tag !== 256 && tag !== 257) continue;
    const value = u16(e + 2) === 3 ? u16(e + 8) : u32(e + 8); // SHORT oder LONG
    if (tag === 256) width = value;
    else height = value;
  }
  return width && height ? { format: 'tiff', width, height } : null;
}

/** Obergrenze: ein A4-Scan mit 600 dpi hat 35 Millionen Pixel, ein Foto mit dem Handy bis etwa 100 */
export const MAX_PIXELS = 120_000_000;

/** wirft, wenn das Bild nicht erkannt wird oder zu groß ist */
export function assertReadableImage(b: Buffer): ImageSize {
  const s = imageSize(b);
  if (!s) throw new Error('Bildformat nicht erkannt (erlaubt: PNG, JPEG, BMP, WebP, TIFF) oder Datei beschädigt');
  if (!s.width || !s.height) throw new Error('Bild ohne Größenangabe');
  if (s.width * s.height > MAX_PIXELS) throw new Error(`Bild zu groß (${s.width} × ${s.height} Pixel, höchstens ${MAX_PIXELS / 1e6} Millionen)`);
  return s;
}
