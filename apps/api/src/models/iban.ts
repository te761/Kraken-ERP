import { UserError } from '../core/errors';

/** IBAN-Prüfziffer nach ISO 13616 (Modulo 97). */
export function isValidIban(raw: string): boolean {
  const iban = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  const digits = (iban.slice(4) + iban.slice(0, 4)).replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55));
  let rest = 0;
  for (const d of digits) rest = (rest * 10 + Number(d)) % 97;
  return rest === 1;
}

export function normalizeIban(data: Record<string, unknown>) {
  if (typeof data.iban !== 'string') return;
  const iban = data.iban.replace(/\s+/g, '').toUpperCase();
  if (!isValidIban(iban)) throw new UserError('Ungültige IBAN', 400, { iban: 'Prüfziffer stimmt nicht' });
  data.iban = iban;
  if (typeof data.bic === 'string') data.bic = data.bic.replace(/\s+/g, '').toUpperCase();
}
