/** Grenzen und Schutzregeln des Odoo-Imports (ohne Datenbank prüfbar). */

/** Adresse von Odoo prüfen: https, oder http nur für den eigenen Rechner bzw. mit ausdrücklicher Erlaubnis (internes Netz) */
export function checkOdooUrl(raw: string, allowHttp = false): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ODOO_URL ist keine gültige Adresse: ${raw}`);
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol !== 'http:') throw new Error(`ODOO_URL muss mit https:// beginnen (nicht ${url.protocol})`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = host === 'localhost' || host === '::1' || /^127\./.test(host);
  if (!loopback && !allowHttp) {
    throw new Error(
      `ODOO_URL beginnt mit http:// – der API-Schlüssel ginge unverschlüsselt durchs Netz. https:// verwenden (ODOO_ALLOW_HTTP=1 erlaubt http ausdrücklich, z. B. im internen Netz).`,
    );
  }
  return url;
}

/** Base64 nur entpacken, wenn das Ergebnis höchstens `max` Byte groß wird (die Länge des Textes verrät es vorher); sonst null */
export function decodeBase64Limited(text: string, max: number): Buffer | null {
  if (Math.floor((text.length * 3) / 4) > max + 3) return null;
  const data = Buffer.from(text, 'base64');
  return data.length > max ? null : data;
}
