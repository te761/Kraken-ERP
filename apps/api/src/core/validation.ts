import { cleanHtml } from './html';
import { z } from 'zod';
import { FieldDef, ModelDef, resolveOptions } from './model';
import { columns } from './registry';

z.config(z.locales.de());

/** Leere Zeichenketten aus Formularen als "kein Wert" behandeln. */
const emptyToNull = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? null : v);

const DIGITS_OF = (f: FieldDef) => f.digits ?? 2;

export function fieldSchema(f: FieldDef): z.ZodType {
  let s: z.ZodType;
  switch (f.type) {
    case 'char':
    case 'text':
    case 'phone':
      s = z.string().trim().max(f.maxLength ?? (f.type === 'text' ? 100_000 : 200));
      break;
    case 'html':
      s = z
        .string()
        .max(f.maxLength ?? 500_000)
        .transform((v) => cleanHtml(v));
      break;
    case 'email':
      s = z.string().trim().toLowerCase().pipe(z.email('Keine gültige E-Mail-Adresse'));
      break;
    case 'url':
      s = z.string().trim().max(200);
      break;
    case 'int':
      s = z.coerce.number().int('Ganze Zahl erwartet');
      break;
    case 'money': {
      // Standard 2 Nachkommastellen; Einkaufspreise je Einheit bis 4 (digits)
      const digits = DIGITS_OF(f);
      const re = new RegExp(`^-?\\d{1,12}(\\.\\d{1,${digits}})?$`);
      s = z
        .union([z.number(), z.string()])
        .transform((v) => String(v).replace(',', '.').trim())
        .refine((v) => re.test(v), `Betrag mit höchstens ${digits} Nachkommastellen erwartet`)
        .transform((v) => Number(v).toFixed(digits));
      break;
    }
    case 'decimal': {
      const digits = DIGITS_OF(f);
      const re = new RegExp(`^-?\\d{1,10}(\\.\\d{1,${digits}})?$`);
      s = z
        .union([z.number(), z.string()])
        .transform((v) => String(v).replace(',', '.').trim())
        .refine((v) => re.test(v), `Zahl mit höchstens ${digits} Nachkommastellen erwartet`)
        .transform((v) => Number(v).toFixed(digits));
      break;
    }
    case 'minutes':
      // 485, "485", "8:05" oder "8,1" (Stunden) → Minuten
      s = z
        .union([z.number(), z.string()])
        .transform((v, ctx) => {
          const t = String(v).trim();
          let m: number | null = null;
          const hm = /^(-)?(\d{1,3}):([0-5]\d)$/.exec(t);
          if (typeof v === 'number' || /^-?\d+$/.test(t)) m = Number(t);
          else if (hm) m = (hm[1] ? -1 : 1) * (Number(hm[2]) * 60 + Number(hm[3]));
          else if (/^-?\d+[,.]\d+$/.test(t)) m = Math.round(Number(t.replace(',', '.')) * 60);
          if (m === null || !Number.isFinite(m)) {
            ctx.addIssue({ code: 'custom', message: 'Dauer als Std:Min erwartet, z. B. 8:30' });
            return z.NEVER;
          }
          return Math.trunc(m);
        });
      break;
    case 'bool':
      s = z.boolean();
      break;
    case 'date':
      s = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Datum im Format JJJJ-MM-TT erwartet');
      break;
    case 'datetime':
      s = z.coerce.date();
      break;
    case 'selection': {
      const keys = resolveOptions(f).map(([k]) => k);
      s = z.string().refine((v) => keys.includes(v), 'Ungültige Auswahl');
      break;
    }
    case 'multiselect': {
      const keys = resolveOptions(f).map(([k]) => k);
      s = z.array(z.string().refine((v) => keys.includes(v), 'Ungültige Auswahl'));
      break;
    }
    case 'many2one':
      s = z.coerce.number().int().positive();
      break;
    case 'many2many':
      s = z.array(z.number().int().positive());
      break;
    case 'secret':
      s = z.string().max(4000);
      break;
    case 'password':
      s = z.string().min(8, 'Mindestens 8 Zeichen');
      break;
    case 'json':
      s = z.record(z.string(), z.unknown());
      break;
    case 'signature':
      s = z
        .string()
        .regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'Bitte unterschreiben')
        .max(1_500_000, 'Unterschrift zu groß');
      break;
    default:
      throw new Error(`Feldtyp ${f.type} nicht schreibbar`);
  }
  if (f.required) {
    return z.preprocess(
      emptyToNull,
      z
        .unknown()
        .refine((v) => v !== null && v !== undefined, 'Pflichtfeld')
        .pipe(s as z.ZodType<any, any>), // eslint-disable-line @typescript-eslint/no-explicit-any
    );
  }
  return z.preprocess(emptyToNull, s.nullable());
}

function writableFields(def: ModelDef) {
  return Object.entries(def.fields).filter(([, f]) => !f.readonly && f.type !== 'one2many');
}

export function createSchema(def: ModelDef) {
  const shape: Record<string, z.ZodType> = {};
  const cols = columns(def);
  for (const [k, f] of writableFields(def)) {
    // Pflichtfeld mit Standardwert in der Datenbank darf fehlen, aber nicht leer gesendet werden.
    shape[k] = f.required && !cols[k]?.hasDefault ? fieldSchema(f) : fieldSchema(f).optional();
  }
  if (cols.active) shape.active = z.boolean().optional();
  return z.object(shape).strict();
}

export function updateSchema(def: ModelDef) {
  const shape: Record<string, z.ZodType> = {};
  for (const [k, f] of writableFields(def)) shape[k] = fieldSchema(f).optional();
  if (columns(def).active) shape.active = z.boolean().optional();
  return z.object(shape).strict();
}

/** Zod-Fehler in { feld: meldung } umwandeln, damit das Formular sie am Feld anzeigen kann. */
export function fieldErrors(err: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of err.issues) {
    const key = issue.path[0] !== undefined ? String(issue.path[0]) : '_';
    if (issue.code === 'unrecognized_keys') {
      for (const k of issue.keys) out[k] = 'Feld ist nicht bekannt oder nicht schreibbar';
      continue;
    }
    if (!out[key]) out[key] = issue.code === 'invalid_type' && issue.input === undefined ? 'Pflichtfeld' : issue.message;
  }
  return out;
}

/** Eingaben eines Aktionsdialogs prüfen */
export function actionSchema(input: Record<string, FieldDef> = {}) {
  const shape: Record<string, z.ZodType> = {};
  for (const [k, f] of Object.entries(input)) shape[k] = f.required ? fieldSchema(f) : fieldSchema(f).optional();
  return z.object(shape).strict();
}
