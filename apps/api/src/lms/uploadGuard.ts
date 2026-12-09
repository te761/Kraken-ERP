import type { NextFunction, Request, Response } from 'express';
import { API_KEY_PREFIX, loadUserContext, userOfApiKey } from '../auth/auth';
import { verifyClaims } from '../auth/token';
import { isModuleOn } from '../core/modules';
import type { UserContext } from '../core/model';

/**
 * SCORM-Pakete kommen als bis zu 1 GB große Rohdaten, die der Body-Parser vollständig in den Speicher liest.
 * Deshalb wird VOR dem Einlesen geprüft, ob die Person überhaupt Pakete hochladen darf (lms_course.write) – vorher
 * reichte irgendeine gültige Anmeldung, und jedes Konto (z. B. Stempel-Terminal) konnte den Server mit wenigen
 * parallelen Anfragen in den Speicherüberlauf treiben. Außerdem wird höchstens ein Paket gleichzeitig eingelesen
 * (Archiv und entpackte Dateien liegen beim Einlesen im Speicher).
 * Der Raw-Parser in main.ts nimmt nur Anfragen an, die diese Prüfung bestanden haben (`scormUploadAllowed`).
 */
export const SCORM_UPLOAD_PATH = /^\/api\/lms\/courses\/\d+\/scorm$/;
const ALLOWED = Symbol('scormUploadAllowed');
export const MAX_PARALLEL_SCORM_UPLOADS = 1;
let running = 0;

export const scormUploadAllowed = (req: unknown) => (req as Record<symbol, unknown>)[ALLOWED] === true;

async function uploader(req: Request): Promise<UserContext | null> {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''));
  if (!m) return null;
  if (m[1].startsWith(API_KEY_PREFIX)) {
    const userId = await userOfApiKey(m[1]);
    return userId ? loadUserContext(userId) : null;
  }
  const claims = verifyClaims(m[1]);
  return claims ? loadUserContext(claims.sub, claims) : null;
}

export function guardScormUpload() {
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'POST' || !SCORM_UPLOAD_PATH.test((req.url ?? '').split('?')[0])) return next();
    // Antwort sofort und Verbindung schließen: der Rest der Anfrage wird nicht gelesen
    const reject = (status: number, message: string) => {
      res.setHeader('Connection', 'close');
      res.status(status).json({ message });
    };
    uploader(req)
      .then((user) => {
        if (!user) return reject(401, 'Bitte anmelden');
        if (!isModuleOn('lms')) return reject(404, 'Schulungen sind ausgeschaltet');
        if (!user.permissions.has('*') && !user.permissions.has('lms_course.write')) return reject(403, 'Keine Berechtigung');
        if (running >= MAX_PARALLEL_SCORM_UPLOADS) return reject(429, 'Es wird gerade schon ein SCORM-Paket eingelesen – bitte gleich noch einmal versuchen');
        running++;
        let released = false;
        // 'close' kommt nach der Antwort und auch bei abgebrochener Übertragung
        res.on('close', () => {
          if (released) return;
          released = true;
          running--;
        });
        (req as unknown as Record<symbol, unknown>)[ALLOWED] = true;
        next();
      })
      .catch(next);
  };
}
