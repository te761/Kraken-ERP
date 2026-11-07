/**
 * Formular-Baukasten: Aufbau einer Vorlage und Prüfung der eingegebenen Daten.
 * Eine Vorlage hat Abschnitte, jeder Abschnitt Felder. Entwürfe dürfen lückenhaft sein (Arbeit vor Ort),
 * beim Abschließen müssen alle Pflichtfelder gefüllt sein.
 */
import { z } from 'zod';
import { UserError } from '../core/errors';

export const FORM_FIELD_TYPES = [
  ['text', 'Text (einzeilig)'],
  ['textarea', 'Text (mehrzeilig)'],
  ['number', 'Zahl'],
  ['int', 'Ganze Zahl'],
  ['date', 'Datum'],
  ['datetime', 'Datum und Uhrzeit'],
  ['bool', 'Häkchen'],
  ['select', 'Auswahl'],
  ['check', 'Prüfpunkt (i.O. / n.i.O. / entfällt)'],
  ['photo', 'Foto'],
  ['signature', 'Unterschrift'],
] as const;

export type FormFieldType = (typeof FORM_FIELD_TYPES)[number][0];

export interface FormField {
  key: string;
  label: string;
  type: FormFieldType;
  required?: boolean;
  options?: string[];
  /** Auswahlwerte, die als Mangel zählen (z. B. „gefährlicher Mangel“) */
  issueOptions?: string[];
  unit?: string;
  help?: string;
  /** Leistung fürs Aufmaß: Interne Referenz des Produkts. Häkchen = Menge 1, Zahl = eingetragene Menge */
  productCode?: string;
  /** Dieses Textfeld liefert die Kundenreferenz (Belegnummer) fürs Aufmaß */
  voucher?: boolean;
  /** Vorbelegen aus der Aufgabe: Feldname(n), mit Leerzeichen getrennt, z. B. „siteZip siteCity“ oder „x_objekt_id“ */
  prefill?: string;
}

/** Feldarten, die als Leistung ins Aufmaß übernommen werden können */
export const SERVICE_FIELD_TYPES: readonly FormFieldType[] = ['bool', 'number', 'int'];

export interface FormSchema {
  sections: { key: string; title: string; fields: FormField[] }[];
}

const KEY = /^[a-z][a-zA-Z0-9_]{0,59}$/;

const fieldDef = z
  .object({
    key: z.string().regex(KEY, 'Kürzel: Kleinbuchstabe am Anfang, dann Buchstaben, Ziffern oder _'),
    label: z.string().trim().min(1).max(200),
    type: z.enum(FORM_FIELD_TYPES.map(([k]) => k) as [FormFieldType, ...FormFieldType[]]),
    required: z.boolean().optional(),
    options: z.array(z.string().trim().min(1).max(100)).max(40).optional(),
    issueOptions: z.array(z.string()).max(40).optional(),
    unit: z.string().trim().max(20).optional(),
    help: z.string().trim().max(300).optional(),
    productCode: z.string().trim().min(1).max(50).optional(),
    voucher: z.boolean().optional(),
    prefill: z.string().trim().regex(/^[a-zA-Z_][a-zA-Z0-9_]*( [a-zA-Z_][a-zA-Z0-9_]*)*$/, 'Feldnamen mit Leerzeichen getrennt').max(200).optional(),
  })
  .strict()
  .refine((f) => f.type !== 'select' || (f.options?.length ?? 0) >= 2, 'Eine Auswahl braucht mindestens zwei Werte')
  .refine((f) => !f.productCode || SERVICE_FIELD_TYPES.includes(f.type), 'Eine Leistung lässt sich nur an Häkchen oder Zahlen hängen')
  .refine((f) => !f.voucher || f.type === 'text', 'Die Belegnummer muss ein einzeiliges Textfeld sein');

export const formSchemaDef = z
  .object({
    sections: z
      .array(
        z
          .object({
            key: z.string().regex(KEY),
            title: z.string().trim().min(1).max(150),
            fields: z.array(fieldDef).max(200),
          })
          .strict(),
      )
      .max(40),
  })
  .strict()
  .superRefine((s, ctx) => {
    const seen = new Set<string>();
    if (s.sections.flatMap((sec) => sec.fields).filter((f) => f.voucher).length > 1) {
      ctx.addIssue({ code: 'custom', message: 'Nur ein Feld kann die Belegnummer liefern' });
    }
    for (const sec of s.sections) {
      for (const f of sec.fields) {
        if (seen.has(f.key)) ctx.addIssue({ code: 'custom', message: `Kürzel „${f.key}“ ist doppelt` });
        seen.add(f.key);
      }
    }
  });

export function parseFormSchema(input: unknown): FormSchema {
  const r = formSchemaDef.safeParse(input);
  if (!r.success) throw new UserError(`Formularaufbau ungültig: ${r.error.issues[0]?.message}`, 400, { schema: r.error.issues[0]?.message ?? 'Ungültig' });
  return r.data as FormSchema;
}

export const CHECK_VALUES = ['io', 'nio', 'na'] as const;
export const CHECK_LABELS: Record<string, string> = { io: 'i.O.', nio: 'n.i.O.', na: 'entfällt' };

function valueSchema(f: FormField): z.ZodType {
  switch (f.type) {
    case 'text':
      return z.string().max(500);
    case 'textarea':
      return z.string().max(10_000);
    case 'number':
      return z.number().finite();
    case 'int':
      return z.number().int();
    case 'date':
      return z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Datum erwartet');
    case 'datetime':
      return z.string().refine((v) => !Number.isNaN(Date.parse(v)), 'Datum und Uhrzeit erwartet');
    case 'bool':
      return z.boolean();
    case 'select':
      return z.string().refine((v) => f.options?.includes(v), 'Ungültige Auswahl');
    case 'check':
      return z.enum(CHECK_VALUES);
    case 'photo':
      return z.array(z.number().int().positive()).max(10);
    case 'signature':
      return z.string().regex(/^data:image\/png;base64,[A-Za-z0-9+/=]+$/, 'Bitte unterschreiben').max(400_000, 'Unterschrift zu groß');
  }
}

const empty = (v: unknown) => v === null || v === undefined || v === '' || v === false || (Array.isArray(v) && v.length === 0);

/**
 * Daten gegen die Vorlage prüfen. Unbekannte Felder werden abgelehnt, leere Werte entfernt.
 * complete = beim Abschließen: Pflichtfelder müssen gefüllt sein.
 */
export function validateFormData(schema: FormSchema, input: unknown, opts: { complete?: boolean } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new UserError('Formulardaten fehlen', 400, { data: 'Ungültig' });
  const data = input as Record<string, unknown>;
  const fields = new Map(schema.sections.flatMap((s) => s.fields).map((f) => [f.key, f]));
  const errors: Record<string, string> = {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    const f = fields.get(key);
    if (!f) {
      errors[`data.${key}`] = 'Feld gehört nicht zum Formular';
      continue;
    }
    if (empty(value) && f.type !== 'bool') continue;
    if (f.type === 'bool' && value === false) continue;
    const r = valueSchema(f).safeParse(value);
    if (!r.success) errors[`data.${key}`] = r.error.issues[0]?.message ?? 'Ungültig';
    else out[key] = r.data;
  }
  if (opts.complete) {
    for (const f of fields.values()) if (f.required && empty(out[f.key])) errors[`data.${f.key}`] = 'Pflichtfeld';
  }
  const n = Object.keys(errors).length;
  if (n) {
    throw new UserError(
      opts.complete ? `Zum Abschließen fehlen noch ${n} Angabe${n === 1 ? '' : 'n'}` : 'Bitte die markierten Felder prüfen',
      400,
      { data: `${n} Feld${n === 1 ? '' : 'er'} prüfen`, ...errors },
    );
  }
  return out;
}

/** Mängel zählen: Prüfpunkte „n.i.O.“ und als Mangel markierte Auswahlwerte */
export function countIssues(schema: FormSchema, data: Record<string, unknown>) {
  let n = 0;
  for (const f of schema.sections.flatMap((s) => s.fields)) {
    const v = data[f.key];
    if (f.type === 'check' && v === 'nio') n++;
    if (f.type === 'select' && typeof v === 'string' && f.issueOptions?.includes(v)) n++;
  }
  return n;
}
