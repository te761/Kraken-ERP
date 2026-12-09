/**
 * ZIP-Leser für SCORM-Pakete (ohne Datenbank): liest aus der Datei, Eintrag für Eintrag, und vertraut den Angaben
 * im Archiv nicht – falsche Prüfsumme, zu kleine Größenangabe, Verschlüsselung und zu viele Einträge fallen auf.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { ZipFile, ZipError, TooManyEntries } = require('../dist/lms/zipfile');
const { zipSync, strToU8 } = require('fflate');

const dir = mkdtempSync(path.join(tmpdir(), 'zipfile-test-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const save = (buf) => {
  const p = path.join(dir, `${n++}.zip`);
  writeFileSync(p, buf);
  return p;
};
const sample = () =>
  Buffer.from(
    zipSync({
      'imsmanifest.xml': [strToU8('<manifest/>'), { level: 0 }],
      'Ordner/größe.txt': strToU8('Größe '.repeat(1000)),
      'leer.txt': new Uint8Array(0),
    }),
  );
/** Lage des Inhaltsverzeichnisses aus dem Ende des Archivs */
const eocdOf = (buf) => {
  const at = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  return { at, count: buf.readUInt16LE(at + 10), dirSize: buf.readUInt32LE(at + 12), dirOffset: buf.readUInt32LE(at + 16) };
};
/** Eintrag im Inhaltsverzeichnis anhand des Namens */
const centralOf = (buf, name) => {
  const { dirOffset } = eocdOf(buf);
  for (let p = dirOffset; buf.readUInt32LE(p) === 0x02014b50; ) {
    const nl = buf.readUInt16LE(p + 28);
    if (buf.subarray(p + 46, p + 46 + nl).toString() === name) return p;
    p += 46 + nl + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  throw new Error(`nicht gefunden: ${name}`);
};
const readAll = async (file) => {
  const z = await ZipFile.open(file, 100);
  try {
    const out = {};
    for (const e of z.entries) out[e.name] = (await z.read(e)).toString();
    return out;
  } finally {
    await z.close();
  }
};

test('liest gespeicherte und komprimierte Einträge, UTF-8-Namen, leere Dateien', async () => {
  const files = await readAll(save(sample()));
  assert.deepEqual(Object.keys(files).sort(), ['Ordner/größe.txt', 'imsmanifest.xml', 'leer.txt']);
  assert.equal(files['imsmanifest.xml'], '<manifest/>');
  assert.equal(files['Ordner/größe.txt'], 'Größe '.repeat(1000));
  assert.equal(files['leer.txt'], '');
});

test('ZIP64-Ende des Inhaltsverzeichnisses wird gelesen', async () => {
  const buf = sample();
  const e = eocdOf(buf);
  const body = buf.subarray(0, e.at);
  const end64 = Buffer.alloc(56);
  end64.writeUInt32LE(0x06064b50, 0);
  end64.writeBigUInt64LE(44n, 4);
  end64.writeUInt16LE(45, 12);
  end64.writeBigUInt64LE(BigInt(e.count), 24);
  end64.writeBigUInt64LE(BigInt(e.count), 32);
  end64.writeBigUInt64LE(BigInt(e.dirSize), 40);
  end64.writeBigUInt64LE(BigInt(e.dirOffset), 48);
  const loc = Buffer.alloc(20);
  loc.writeUInt32LE(0x07064b50, 0);
  loc.writeBigUInt64LE(BigInt(body.length), 8);
  loc.writeUInt32LE(1, 16);
  const end = Buffer.from(buf.subarray(e.at, e.at + 22));
  end.writeUInt16LE(0xffff, 8);
  end.writeUInt16LE(0xffff, 10);
  end.writeUInt32LE(0xffffffff, 12);
  end.writeUInt32LE(0xffffffff, 16);
  const files = await readAll(save(Buffer.concat([body, end64, loc, end])));
  assert.equal(files['Ordner/größe.txt'], 'Größe '.repeat(1000));
});

test('falsche Prüfsumme, zu klein angegebene Größe und Verschlüsselung werden abgelehnt', async () => {
  const crc = sample();
  crc.writeUInt32LE(crc.readUInt32LE(centralOf(crc, 'Ordner/größe.txt') + 16) ^ 1, centralOf(crc, 'Ordner/größe.txt') + 16);
  await assert.rejects(readAll(save(crc)), (err) => err instanceof ZipError && /Prüfsumme/.test(err.message));

  // entpackt größer als im Inhaltsverzeichnis angegeben (Zip-Bombe mit gefälschter Größe): Abbruch beim Entpacken
  const lie = sample();
  lie.writeUInt32LE(10, centralOf(lie, 'Ordner/größe.txt') + 24);
  await assert.rejects(readAll(save(lie)), (err) => err instanceof ZipError && /größer als angegeben/.test(err.message));

  const enc = sample();
  const p = centralOf(enc, 'imsmanifest.xml');
  enc.writeUInt16LE(enc.readUInt16LE(p + 8) | 1, p + 8);
  await assert.rejects(readAll(save(enc)), (err) => err instanceof ZipError && /verschlüsselt/.test(err.message));
});

test('kein ZIP, abgeschnittenes Archiv, zu viele Einträge', async () => {
  await assert.rejects(ZipFile.open(save(Buffer.from('kein zip, nur Text')), 100), ZipError);
  const buf = sample();
  await assert.rejects(ZipFile.open(save(buf.subarray(0, buf.length - 30)), 100), ZipError);
  const many = Buffer.from(zipSync(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${i}.txt`, strToU8('x')]))));
  await assert.rejects(ZipFile.open(save(many), 10), TooManyEntries);
  // Verweis aus dem Inhaltsverzeichnis hinter das Dateiende
  const far = sample();
  far.writeUInt32LE(far.length + 100, centralOf(far, 'leer.txt') + 42);
  await assert.rejects(readAll(save(far)), ZipError);
});
