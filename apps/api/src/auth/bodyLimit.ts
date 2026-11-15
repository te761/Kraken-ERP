import type { NextFunction, Request, Response } from 'express';
import { API_KEY_PREFIX, userOfApiKey } from './auth';
import { verifyToken } from './token';

/**
 * Anfragen ohne gültige Anmeldung dürfen nur klein sein. Der JSON-Parser nimmt wegen Fotos und Belegen (Base64) bis zu 25 MB an –
 * ohne diese Sperre könnte jede/r ohne Konto den Server mit großen Anfragen an die Anmeldung belasten.
 * Die Prüfung der Anmeldung (Token oder API-Schlüssel) läuft nur, wenn die Anfrage größer ist – normale Anfragen kosten nichts extra.
 * Muss vor den Body-Parsern eingehängt werden.
 */
export const ANONYMOUS_BODY_LIMIT = 64 * 1024;

async function hasSession(req: Request): Promise<boolean> {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
  if (!m) return false;
  return m[1].startsWith(API_KEY_PREFIX) ? (await userOfApiKey(m[1])) !== null : verifyToken(m[1]) !== null;
}

export function limitAnonymousBodies(limit = ANONYMOUS_BODY_LIMIT) {
  return (req: Request, res: Response, next: NextFunction) => {
    const declared = req.headers['content-length'];
    const chunked = req.headers['transfer-encoding'] !== undefined;
    // klein und mit angegebener Länge (Node hält sich an die Länge): durchlassen
    if (!chunked && (declared === undefined || Number(declared) <= limit)) return next();
    hasSession(req)
      .then((ok) => {
        if (ok) return next();
        // Verbindung schließen, damit der Rest der Anfrage gar nicht erst gelesen wird
        res.setHeader('Connection', 'close');
        // ohne Längenangabe (chunked) lässt sich die Größe nicht vorab prüfen
        if (chunked) return void res.status(411).json({ message: 'Ohne Anmeldung ist eine Längenangabe (Content-Length) nötig' });
        res.status(413).json({ message: `Ohne Anmeldung sind nur Anfragen bis ${Math.round(limit / 1024)} KB erlaubt` });
      })
      .catch(next);
  };
}
