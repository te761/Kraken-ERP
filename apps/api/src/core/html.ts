/**
 * Formatierter Text (Feldtyp „html“, z. B. QM-Dokumente, Lektionen): erlaubte Auszeichnung (sanitize-html, MIT) und
 * Umsetzung in pdfmake für PDFs (htmlparser2, MIT). Nur eine kleine, sichere Teilmenge – kein Skript, kein Stil.
 */
import sanitize from 'sanitize-html';
import { parseDocument } from 'htmlparser2';
import type { ChildNode, Element } from 'domhandler';
import type { Content } from 'pdfmake/interfaces';

const OPTIONS: sanitize.IOptions = {
  allowedTags: ['h1', 'h2', 'h3', 'h4', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'u', 's', 'ul', 'ol', 'li', 'blockquote', 'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'code', 'pre'],
  allowedAttributes: { a: ['href'], td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan'] },
  allowedSchemes: ['http', 'https', 'mailto'],
  transformTags: { b: 'strong', i: 'em', a: sanitize.simpleTransform('a', { rel: 'noopener noreferrer', target: '_blank' }) },
};

export const cleanHtml = (html: string) => sanitize(html, { ...OPTIONS, allowedAttributes: { ...OPTIONS.allowedAttributes, a: ['href', 'rel', 'target'] } });

const LINE_END = new Set(['br', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr']);

/**
 * reiner Text (Listen, Suche, Export): Text aus dem zerlegten Dokument statt Ersetzen per Suchmuster – so bleiben
 * keine Reste von Tags übrig, und Zeichenreferenzen werden genau einmal aufgelöst (`&amp;lt;` ergibt `&lt;`).
 * Skripte, Stile und Kommentare fallen weg; nach Absätzen, Überschriften, Listenpunkten und Tabellenzeilen ein Umbruch.
 */
export const htmlToText = (html: string | null | undefined) => {
  if (!html) return '';
  let out = '';
  const walk = (nodes: ChildNode[]) => {
    for (const n of nodes) {
      if (n.type === 'text') out += (n as unknown as { data: string }).data;
      else if (n.type === 'tag') {
        walk((n as Element).children);
        if (LINE_END.has((n as Element).name)) out += '\n';
      }
    }
  };
  walk(parseDocument(html).children);
  return out.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
};

type Marks = { bold?: boolean; italics?: boolean; decoration?: 'underline' | 'lineThrough'; link?: string; font?: string };

function inline(nodes: ChildNode[], marks: Marks = {}): Content[] {
  const out: Content[] = [];
  for (const n of nodes) {
    if (n.type === 'text') {
      const text = (n as unknown as { data: string }).data.replace(/\s+/g, ' ');
      if (text) out.push({ text, ...marks } as Content);
      continue;
    }
    if (n.type !== 'tag') continue;
    const e = n as Element;
    const m = { ...marks };
    if (e.name === 'strong') m.bold = true;
    if (e.name === 'em') m.italics = true;
    if (e.name === 'u') m.decoration = 'underline';
    if (e.name === 's') m.decoration = 'lineThrough';
    if (e.name === 'a' && e.attribs.href) m.link = e.attribs.href;
    if (e.name === 'br') {
      out.push({ text: '\n' });
      continue;
    }
    out.push(...inline(e.children, m));
  }
  return out;
}

const SIZES: Record<string, number> = { h1: 15, h2: 13, h3: 11.5, h4: 10.5 };

function block(nodes: ChildNode[]): Content[] {
  const out: Content[] = [];
  let loose: ChildNode[] = [];
  const flush = () => {
    const t = inline(loose);
    if (t.some((x) => typeof x === 'object' && 'text' in x && String((x as { text: string }).text).trim())) out.push({ text: t, margin: [0, 0, 0, 5] });
    loose = [];
  };
  for (const n of nodes) {
    if (n.type !== 'tag' || ['strong', 'em', 'u', 's', 'a', 'br', 'code'].includes((n as Element).name)) {
      loose.push(n);
      continue;
    }
    flush();
    const e = n as Element;
    if (SIZES[e.name]) out.push({ text: inline(e.children), bold: true, fontSize: SIZES[e.name], margin: [0, 8, 0, 4] });
    else if (e.name === 'p') out.push({ text: inline(e.children), margin: [0, 0, 0, 5] });
    else if (e.name === 'hr') out.push({ canvas: [{ type: 'line', x1: 0, y1: 2, x2: 480, y2: 2, lineWidth: 0.5, lineColor: '#999999' }], margin: [0, 4, 0, 6] });
    else if (e.name === 'blockquote') out.push({ stack: block(e.children), margin: [12, 0, 0, 5], color: '#444444' });
    else if (e.name === 'pre') out.push({ text: inline(e.children), margin: [0, 0, 0, 5], preserveLeadingSpaces: true, fontSize: 8.5 });
    else if (e.name === 'ul' || e.name === 'ol') {
      const items = e.children.filter((c): c is Element => c.type === 'tag' && (c as Element).name === 'li').map((li) => ({ stack: block(li.children) }));
      out.push(e.name === 'ul' ? { ul: items, margin: [0, 0, 0, 5] } : { ol: items, margin: [0, 0, 0, 5] });
    } else if (e.name === 'table') {
      const rows: Content[][] = [];
      const walk = (x: Element) => {
        for (const c of x.children) {
          if (c.type !== 'tag') continue;
          const el = c as Element;
          if (el.name === 'tr') rows.push(el.children.filter((td): td is Element => td.type === 'tag').map((td) => ({ stack: block(td.children), bold: td.name === 'th' }) as Content));
          else walk(el);
        }
      };
      walk(e);
      const cols = Math.max(1, ...rows.map((r) => r.length));
      for (const r of rows) while (r.length < cols) r.push({ text: '' });
      if (rows.length) out.push({ table: { widths: Array(cols).fill('*'), body: rows }, layout: 'lightHorizontalLines', margin: [0, 2, 0, 8] });
    } else out.push(...block(e.children));
  }
  flush();
  return out;
}

/** formatierten Text in pdfmake-Inhalt umsetzen */
export function htmlToPdf(html: string | null | undefined): Content[] {
  if (!html) return [];
  return block(parseDocument(cleanHtml(html)).children);
}
