/**
 * Zweite Bereinigung beim Anzeigen von formatiertem Text (der Server bereinigt schon beim Speichern, siehe
 * apps/api/src/core/html.ts – gleiche Liste). Schützt vor gespeichertem HTML, das an der Eingabeprüfung vorbei
 * in die Datenbank kam (direktes SQL, Importe). Ohne Abhängigkeit: DOMParser führt keine Skripte aus und lädt nichts.
 */
const TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'code', 'pre']);
/** Inhalt samt Kindern verwerfen (sonst würde z. B. Skripttext als Text erscheinen) */
const DROP = new Set(['script', 'style', 'template', 'iframe', 'object', 'embed', 'noscript', 'svg', 'math', 'title', 'textarea', 'select']);
const ATTRS: Record<string, string[]> = { a: ['href'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] };

export function safeUrl(href: string): string | null {
  const v = href.trim();
  // relative Links und Anker erlaubt, sonst nur http(s) und mailto
  if (/^(https?:|mailto:)/i.test(v)) return v;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v.replace(/[\s\u0000-\u001f]/g, ''))) return null;
  return v;
}

function clean(src: Node, doc: Document): Node[] {
  const out: Node[] = [];
  for (const n of Array.from(src.childNodes)) {
    if (n.nodeType === Node.TEXT_NODE) {
      out.push(doc.createTextNode(n.textContent ?? ''));
      continue;
    }
    if (n.nodeType !== Node.ELEMENT_NODE) continue;
    const el = n as Element;
    const tag = el.localName;
    if (DROP.has(tag)) continue;
    const kids = clean(el, doc);
    if (!TAGS.has(tag)) {
      out.push(...kids); // unbekannte Auszeichnung: nur den Inhalt behalten
      continue;
    }
    const copy = doc.createElement(tag);
    for (const name of ATTRS[tag] ?? []) {
      const v = el.getAttribute(name);
      if (v == null) continue;
      if (name === 'href') {
        const url = safeUrl(v);
        if (url !== null) copy.setAttribute('href', url);
      } else if (/^\d{1,3}$/.test(v)) copy.setAttribute(name, v);
    }
    if (tag === 'a') {
      copy.setAttribute('rel', 'noopener noreferrer');
      copy.setAttribute('target', '_blank');
    }
    copy.append(...kids);
    out.push(copy);
  }
  return out;
}

export function sanitizeHtml(html: string): string {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const target = document.implementation.createHTMLDocument('');
  const wrap = target.createElement('div');
  wrap.append(...clean(parsed.body, target));
  return wrap.innerHTML;
}
