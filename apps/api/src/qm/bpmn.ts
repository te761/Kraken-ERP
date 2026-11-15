/**
 * BPMN 2.0 → SVG (eigene, kleine Darstellung für das PDF der QM-Prozesse).
 *
 * Liest die gespeicherte BPMN-Datei (XML mit Diagramm-Daten, wie sie der Editor in der Oberfläche schreibt) und zeichnet
 * Pools, Bahnen, Aufgaben, Ereignisse, Gateways, Datenobjekte, Anmerkungen und Flüsse in der üblichen Notation.
 * Keine Browser-Abhängigkeit: das PDF entsteht auf dem Server, auch für Abläufe ohne geöffneten Editor.
 *
 * Sicherheit: Dateien mit DOCTYPE/ENTITY werden abgelehnt (keine externen Entitäten, keine Entitäts-Bomben),
 * Größe und Anzahl der Elemente sind begrenzt.
 */
import { XMLParser } from 'fast-xml-parser';
import { UserError } from '../core/errors';

export const MAX_BPMN_BYTES = 2_000_000;
const MAX_SHAPES = 1500;

type Obj = Record<string, unknown>;
const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  removeNSPrefix: true,
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  isArray: () => true,
});

const arr = <T = Obj>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : v == null ? [] : [v as T]);
const attr = (o: Obj | undefined, k: string) => (o?.[`@${k}`] == null ? undefined : String(o[`@${k}`]));
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

interface Bounds { x: number; y: number; w: number; h: number }
interface El { id: string; tag: string; name: string; o: Obj; text: string }
interface Shape { el: El; b: Bounds; expanded: boolean; horizontal: boolean; marker: boolean; label?: Bounds }
interface Edge { el: El; pts: [number, number][]; label?: Bounds }
export interface Diagram { shapes: Shape[]; edges: Edge[]; els: Map<string, El> }

const txtOf = (v: unknown): string => {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(txtOf).join('');
  if (typeof v === 'object') return txtOf((v as Obj)['#text']);
  return String(v);
};

function boundsOf(o: Obj | undefined): Bounds | undefined {
  const b = arr(o?.Bounds)[0];
  if (!b) return undefined;
  const r = { x: num(b['@x']), y: num(b['@y']), w: num(b['@width']), h: num(b['@height']) };
  return Object.values(r).every((n) => Number.isFinite(n) && Math.abs(n) < 100_000) ? r : undefined;
}

/** Prüft die Datei und liefert die Elemente samt Diagramm-Daten; wirft verständliche Fehler. */
export function parseBpmn(xml: string): Diagram {
  if (Buffer.byteLength(xml) > MAX_BPMN_BYTES) throw new UserError('Die BPMN-Datei ist zu groß (höchstens 2 MB)', 400);
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new UserError('Die BPMN-Datei enthält eine DOCTYPE-/ENTITY-Angabe und wird aus Sicherheitsgründen abgelehnt', 400);
  let doc: Obj;
  try {
    doc = parser.parse(xml) as Obj;
  } catch {
    throw new UserError('Das ist keine gültige BPMN-Datei (XML nicht lesbar)', 400);
  }
  const defs = arr(doc.definitions)[0];
  if (!defs) throw new UserError('Das ist keine BPMN-2.0-Datei (Element „definitions“ fehlt)', 400);

  const els = new Map<string, El>();
  const shapesRaw: Obj[] = [];
  const edgesRaw: Obj[] = [];
  const visit = (o: Obj, tag: string, inDi: boolean) => {
    if (inDi || tag === 'BPMNDiagram') {
      if (tag === 'BPMNShape') shapesRaw.push(o);
      else if (tag === 'BPMNEdge') edgesRaw.push(o);
      for (const [k, v] of Object.entries(o)) if (!k.startsWith('@') && k !== '#text') for (const c of arr(v)) if (typeof c === 'object') visit(c as Obj, k, true);
      return;
    }
    const id = attr(o, 'id');
    if (id) els.set(id, { id, tag, name: attr(o, 'name') ?? '', o, text: txtOf(arr(o.text)[0]) });
    for (const [k, v] of Object.entries(o)) if (!k.startsWith('@') && k !== '#text') for (const c of arr(v)) if (typeof c === 'object') visit(c as Obj, k, false);
  };
  visit(defs, 'definitions', false);
  if (shapesRaw.length > MAX_SHAPES) throw new UserError(`Das Diagramm hat zu viele Elemente (höchstens ${MAX_SHAPES})`, 400);

  const shapes: Shape[] = [];
  for (const s of shapesRaw) {
    const el = els.get(attr(s, 'bpmnElement') ?? '');
    const b = boundsOf(s);
    if (!el || !b) continue;
    shapes.push({
      el,
      b,
      expanded: attr(s, 'isExpanded') === 'true',
      horizontal: attr(s, 'isHorizontal') !== 'false',
      marker: attr(s, 'isMarkerVisible') === 'true',
      label: boundsOf(arr(s.BPMNLabel)[0]),
    });
  }
  const edges: Edge[] = [];
  for (const e of edgesRaw) {
    const el = els.get(attr(e, 'bpmnElement') ?? '');
    const pts = arr(e.waypoint).map((w) => [num(w['@x']), num(w['@y'])] as [number, number]);
    if (!el || pts.length < 2 || pts.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 100_000 || Math.abs(y) > 100_000)) continue;
    edges.push({ el, pts, label: boundsOf(arr(e.BPMNLabel)[0]) });
  }
  if (!shapes.length) throw new UserError('Die Datei enthält kein Diagramm (BPMN-Diagramm-Daten fehlen oder es ist leer)', 400);
  return { shapes, edges, els };
}

/* ───────────── Zeichnen ───────────── */

const INK = '#22242a';
const FONT = 'Barlow';
const FS = 11;
const charW = (fs: number) => fs * 0.5;

/** Text auf Zeilen umbrechen (Näherung für die Schriftbreite) */
function wrap(text: string, width: number, fs = FS): string[] {
  const max = Math.max(3, Math.floor(width / charW(fs)));
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let cur = '';
    for (let word of para.split(/\s+/).filter(Boolean)) {
      while (word.length > max) {
        if (cur) { lines.push(cur); cur = ''; }
        lines.push(word.slice(0, max));
        word = word.slice(max);
      }
      if (!cur) cur = word;
      else if ((cur + ' ' + word).length <= max) cur += ' ' + word;
      else { lines.push(cur); cur = word; }
    }
    lines.push(cur);
  }
  return lines.filter((l, i) => l || i < lines.length - 1);
}

function textBlock(lines: string[], cx: number, y: number, anchor: 'middle' | 'start', fs = FS, extra = ''): string {
  if (!lines.length) return '';
  const lh = fs * 1.2;
  return `<text x="${cx}" y="${y}" font-family="${FONT}" font-size="${fs}" fill="${INK}" text-anchor="${anchor}" ${extra}>${lines
    .map((l, i) => `<tspan x="${cx}" dy="${i === 0 ? 0 : lh}">${esc(l)}</tspan>`)
    .join('')}</text>`;
}
/** Text mittig in einem Kasten */
function centered(text: string, b: Bounds, pad = 5, fs = FS): string {
  const lines = wrap(text, b.w - pad * 2, fs);
  const lh = fs * 1.2;
  const maxLines = Math.max(1, Math.floor((b.h - pad) / lh));
  const shown = lines.slice(0, maxLines);
  const y = b.y + b.h / 2 - ((shown.length - 1) * lh) / 2 + fs * 0.35;
  return textBlock(shown, b.x + b.w / 2, y, 'middle', fs);
}
/** Beschriftung außerhalb (Ereignis, Gateway, Datenobjekt): im DI-Rahmen, sonst unter der Form */
function outside(text: string, s: Shape): string {
  if (!text) return '';
  const lb = s.label ?? { x: s.b.x + s.b.w / 2 - 45, y: s.b.y + s.b.h + 4, w: 90, h: 30 };
  return textBlock(wrap(text, Math.max(lb.w, 60)), lb.x + lb.w / 2, lb.y + FS * 0.9, 'middle');
}

const stroke = (w = 1.5, extra = '') => `stroke="${INK}" stroke-width="${w}" ${extra}`;

function icon(kind: string, x: number, y: number): string {
  const g = (inner: string) => `<g transform="translate(${x} ${y})">${inner}</g>`;
  switch (kind) {
    case 'userTask':
      return g(`<circle cx="7" cy="4" r="3" fill="#fff" ${stroke(1)}/><path d="M1 13 Q1 8 7 8 Q13 8 13 13 Z" fill="#fff" ${stroke(1)}/>`);
    case 'serviceTask':
      return g(`<circle cx="7" cy="7" r="5" fill="#fff" ${stroke(2, 'stroke-dasharray="2 1.6"')}/><circle cx="7" cy="7" r="3" fill="#fff" ${stroke(1)}/>`);
    case 'sendTask':
      return g(`<rect x="0" y="2" width="14" height="10" fill="${INK}"/><path d="M0 2 L7 8 L14 2" fill="none" stroke="#fff" stroke-width="1.2"/>`);
    case 'receiveTask':
      return g(`<rect x="0" y="2" width="14" height="10" fill="#fff" ${stroke(1)}/><path d="M0 2 L7 8 L14 2" fill="none" ${stroke(1)}/>`);
    case 'manualTask':
      return g(`<path d="M1 8 L1 5 L3 5 L3 3 L5 3 L5 2 L7 2 L7 3 L11 3 Q13 3 13 5 L13 8 Q13 12 9 12 L5 12 Q1 12 1 8 Z" fill="#fff" ${stroke(1)}/>`);
    case 'scriptTask':
      return g(`<path d="M3 0 L13 0 L13 12 Q13 14 11 14 L1 14 Q3 14 3 12 Z" fill="#fff" ${stroke(1)}/><path d="M5 4 H10 M5 7 H10 M5 10 H9" ${stroke(1)}/>`);
    case 'businessRuleTask':
      return g(`<rect x="0" y="1" width="14" height="12" fill="#fff" ${stroke(1)}/><rect x="0" y="1" width="14" height="3" fill="#cfd4da" ${stroke(1)}/><path d="M0 8 H14 M5 4 V13" ${stroke(1)}/>`);
    default:
      return '';
  }
}

const DEF_TAGS: Record<string, string> = {
  messageEventDefinition: 'message', timerEventDefinition: 'timer', errorEventDefinition: 'error', signalEventDefinition: 'signal',
  terminateEventDefinition: 'terminate', escalationEventDefinition: 'escalation', conditionalEventDefinition: 'conditional',
  linkEventDefinition: 'link', compensateEventDefinition: 'compensate', cancelEventDefinition: 'cancel',
};

function eventIcon(kind: string, cx: number, cy: number, r: number, filled: boolean): string {
  const f = filled ? INK : '#fff';
  const line = filled ? '#fff' : INK;
  switch (kind) {
    case 'message': {
      const w = r * 1.1, h = r * 0.8;
      return `<rect x="${cx - w / 2}" y="${cy - h / 2}" width="${w}" height="${h}" fill="${f}" ${stroke(1)}/><path d="M${cx - w / 2} ${cy - h / 2} L${cx} ${cy + h * 0.05} L${cx + w / 2} ${cy - h / 2}" fill="none" stroke="${line}" stroke-width="1"/>`;
    }
    case 'timer': {
      const t = r * 0.62;
      let ticks = '';
      for (let i = 0; i < 12; i++) {
        const a = (i * Math.PI) / 6;
        ticks += `M${cx + Math.sin(a) * t * 0.82} ${cy - Math.cos(a) * t * 0.82} L${cx + Math.sin(a) * t} ${cy - Math.cos(a) * t} `;
      }
      return `<circle cx="${cx}" cy="${cy}" r="${t}" fill="#fff" ${stroke(1)}/><path d="${ticks}M${cx} ${cy} L${cx} ${cy - t * 0.6} M${cx} ${cy} L${cx + t * 0.45} ${cy}" fill="none" ${stroke(1)}/>`;
    }
    case 'error':
      return `<path d="M${cx - r * 0.5} ${cy + r * 0.5} L${cx - r * 0.2} ${cy - r * 0.35} L${cx + r * 0.15} ${cy + r * 0.1} L${cx + r * 0.5} ${cy - r * 0.55} L${cx + r * 0.25} ${cy + r * 0.45} L${cx - r * 0.1} ${cy} Z" fill="${f}" ${stroke(1)}/>`;
    case 'signal':
      return `<path d="M${cx} ${cy - r * 0.55} L${cx + r * 0.55} ${cy + r * 0.45} L${cx - r * 0.55} ${cy + r * 0.45} Z" fill="${f}" ${stroke(1)}/>`;
    case 'terminate':
      return `<circle cx="${cx}" cy="${cy}" r="${r * 0.6}" fill="${INK}"/>`;
    case 'escalation':
      return `<path d="M${cx} ${cy - r * 0.6} L${cx + r * 0.5} ${cy + r * 0.5} L${cx} ${cy + r * 0.1} L${cx - r * 0.5} ${cy + r * 0.5} Z" fill="${f}" ${stroke(1)}/>`;
    case 'conditional':
      return `<rect x="${cx - r * 0.45}" y="${cy - r * 0.55}" width="${r * 0.9}" height="${r * 1.1}" fill="#fff" ${stroke(1)}/><path d="M${cx - r * 0.25} ${cy - r * 0.25} H${cx + r * 0.25} M${cx - r * 0.25} ${cy} H${cx + r * 0.25} M${cx - r * 0.25} ${cy + r * 0.25} H${cx + r * 0.25}" ${stroke(1)}/>`;
    case 'link':
      return `<path d="M${cx - r * 0.55} ${cy - r * 0.25} H${cx + r * 0.1} V${cy - r * 0.55} L${cx + r * 0.6} ${cy} L${cx + r * 0.1} ${cy + r * 0.55} V${cy + r * 0.25} H${cx - r * 0.55} Z" fill="${f}" ${stroke(1)}/>`;
    case 'compensate':
      return `<path d="M${cx} ${cy} L${cx + r * 0.5} ${cy - r * 0.4} V${cy + r * 0.4} Z M${cx - r * 0.5} ${cy} L${cx} ${cy - r * 0.4} V${cy + r * 0.4} Z" fill="${f}" ${stroke(1)}/>`;
    case 'cancel':
      return `<path d="M${cx - r * 0.4} ${cy - r * 0.4} L${cx + r * 0.4} ${cy + r * 0.4} M${cx + r * 0.4} ${cy - r * 0.4} L${cx - r * 0.4} ${cy + r * 0.4}" ${stroke(2)}/>`;
    default:
      return '';
  }
}

const TASKS = new Set(['task', 'userTask', 'serviceTask', 'sendTask', 'receiveTask', 'manualTask', 'businessRuleTask', 'scriptTask', 'callActivity']);
const SUBS = new Set(['subProcess', 'transaction', 'adHocSubProcess']);
const GATES = new Set(['exclusiveGateway', 'parallelGateway', 'inclusiveGateway', 'eventBasedGateway', 'complexGateway']);
const EVENTS = new Set(['startEvent', 'endEvent', 'intermediateCatchEvent', 'intermediateThrowEvent', 'boundaryEvent']);

function eventDef(el: El): string {
  for (const k of Object.keys(el.o)) if (DEF_TAGS[k]) return DEF_TAGS[k];
  return '';
}

function drawShape(s: Shape): string {
  const { el, b } = s;
  const cx = b.x + b.w / 2;
  const cy = b.y + b.h / 2;
  const tag = el.tag;
  if (TASKS.has(tag) || SUBS.has(tag)) {
    const call = tag === 'callActivity';
    const sub = SUBS.has(tag);
    const expanded = sub && s.expanded;
    let out = `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="10" ry="10" fill="#fff" ${stroke(call ? 3.5 : 1.5, tag === 'adHocSubProcess' || (el.o['@triggeredByEvent'] === 'true') ? 'stroke-dasharray="1 4" stroke-linecap="round"' : '')}/>`;
    if (tag === 'transaction') out += `<rect x="${b.x + 3}" y="${b.y + 3}" width="${b.w - 6}" height="${b.h - 6}" rx="8" ry="8" fill="none" ${stroke(1)}/>`;
    if (expanded) out += textBlock(wrap(el.name, b.w - 16).slice(0, 2), cx, b.y + 15, 'middle');
    else if (el.name) out += centered(el.name, { x: b.x, y: b.y + (TASKS.has(tag) && icon(tag, 0, 0) ? 8 : 0), w: b.w, h: b.h - (sub ? 10 : 0) });
    if (!expanded) out += icon(tag, b.x + 5, b.y + 5);
    // Markierungen unten mittig: [+] bei eingeklapptem Unterprozess, Schleife/Mehrfach
    const marks: string[] = [];
    if (sub && !expanded) marks.push('sub');
    const mi = arr(el.o.multiInstanceLoopCharacteristics)[0];
    if (mi) marks.push(attr(mi, 'isSequential') === 'true' ? 'seq' : 'par');
    else if (el.o.standardLoopCharacteristics) marks.push('loop');
    if (el.o.compensation !== undefined || attr(el.o, 'isForCompensation') === 'true') marks.push('comp');
    if (tag === 'adHocSubProcess') marks.push('adhoc');
    const mw = 14;
    let mx = cx - (marks.length * mw + (marks.length - 1) * 4) / 2;
    const my = b.y + b.h - 17;
    for (const m of marks) {
      if (m === 'sub') out += `<rect x="${mx}" y="${my}" width="${mw}" height="${mw}" fill="#fff" ${stroke(1)}/><path d="M${mx + 3} ${my + 7} H${mx + 11} M${mx + 7} ${my + 3} V${my + 11}" ${stroke(1)}/>`;
      else if (m === 'par') out += `<path d="M${mx + 3} ${my + 2} V${my + 12} M${mx + 7} ${my + 2} V${my + 12} M${mx + 11} ${my + 2} V${my + 12}" ${stroke(1.6)}/>`;
      else if (m === 'seq') out += `<path d="M${mx + 2} ${my + 3} H${mx + 12} M${mx + 2} ${my + 7} H${mx + 12} M${mx + 2} ${my + 11} H${mx + 12}" ${stroke(1.6)}/>`;
      else if (m === 'loop') out += `<path d="M${mx + 3} ${my + 10} A5 5 0 1 1 ${mx + 11} ${my + 9} M${mx + 11} ${my + 9} L${mx + 13} ${my + 6} M${mx + 11} ${my + 9} L${mx + 8} ${my + 8}" fill="none" ${stroke(1.2)}/>`;
      else if (m === 'comp') out += `<path d="M${mx + 7} ${my + 7} L${mx + 13} ${my + 3} V${my + 11} Z M${mx + 1} ${my + 7} L${mx + 7} ${my + 3} V${my + 11} Z" fill="#fff" ${stroke(1)}/>`;
      else if (m === 'adhoc') out += `<path d="M${mx + 1} ${my + 8} Q${mx + 4} ${my + 3} ${mx + 7} ${my + 8} T${mx + 13} ${my + 8}" fill="none" ${stroke(1.4)}/>`;
      mx += mw + 4;
    }
    return out;
  }
  if (EVENTS.has(tag)) {
    const r = Math.min(b.w, b.h) / 2;
    const def = eventDef(el);
    const throwing = tag === 'endEvent' || tag === 'intermediateThrowEvent';
    let out = '';
    const dashed = tag === 'boundaryEvent' && attr(el.o, 'cancelActivity') === 'false' ? 'stroke-dasharray="4 3"' : '';
    out += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff" ${stroke(tag === 'endEvent' ? 4 : 1.5, dashed)}/>`;
    if (tag === 'intermediateCatchEvent' || tag === 'intermediateThrowEvent' || tag === 'boundaryEvent') out += `<circle cx="${cx}" cy="${cy}" r="${r - 3}" fill="none" ${stroke(1.5, dashed)}/>`;
    out += eventIcon(def, cx, cy, r, throwing);
    out += outside(el.name, s);
    return out;
  }
  if (GATES.has(tag)) {
    let out = `<path d="M${cx} ${b.y} L${b.x + b.w} ${cy} L${cx} ${b.y + b.h} L${b.x} ${cy} Z" fill="#fff" ${stroke(1.5)}/>`;
    const r = Math.min(b.w, b.h) / 4;
    if (tag === 'parallelGateway') out += `<path d="M${cx - r} ${cy} H${cx + r} M${cx} ${cy - r} V${cy + r}" ${stroke(3)}/>`;
    else if (tag === 'inclusiveGateway') out += `<circle cx="${cx}" cy="${cy}" r="${r * 1.1}" fill="none" ${stroke(2.5)}/>`;
    else if (tag === 'exclusiveGateway' && s.marker) out += `<path d="M${cx - r * 0.9} ${cy - r * 0.9} L${cx + r * 0.9} ${cy + r * 0.9} M${cx + r * 0.9} ${cy - r * 0.9} L${cx - r * 0.9} ${cy + r * 0.9}" ${stroke(3)}/>`;
    else if (tag === 'complexGateway') out += `<path d="M${cx - r} ${cy} H${cx + r} M${cx} ${cy - r} V${cy + r} M${cx - r * 0.7} ${cy - r * 0.7} L${cx + r * 0.7} ${cy + r * 0.7} M${cx + r * 0.7} ${cy - r * 0.7} L${cx - r * 0.7} ${cy + r * 0.7}" ${stroke(2.5)}/>`;
    else if (tag === 'eventBasedGateway') out += `<circle cx="${cx}" cy="${cy}" r="${r * 1.3}" fill="none" ${stroke(1)}/><circle cx="${cx}" cy="${cy}" r="${r * 1.05}" fill="none" ${stroke(1)}/><path d="M${cx} ${cy - r * 0.7} L${cx + r * 0.67} ${cy - r * 0.2} L${cx + r * 0.4} ${cy + r * 0.55} H${cx - r * 0.4} L${cx - r * 0.67} ${cy - r * 0.2} Z" fill="none" ${stroke(1)}/>`;
    out += outside(el.name, s);
    return out;
  }
  if (tag === 'participant' || tag === 'lane') {
    const horizontal = s.horizontal;
    const band = 30;
    let out = `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="#fff" fill-opacity="0.6" ${stroke(1.5)}/>`;
    if (horizontal) out += `<path d="M${b.x + band} ${b.y} V${b.y + b.h}" ${stroke(1.5)}/>`;
    else out += `<path d="M${b.x} ${b.y + band} H${b.x + b.w}" ${stroke(1.5)}/>`;
    if (el.name) {
      if (horizontal) {
        const lines = wrap(el.name, b.h - 10).slice(0, 2);
        out += `<g transform="rotate(-90 ${b.x + band / 2} ${cy})">${textBlock(lines, b.x + band / 2, cy - ((lines.length - 1) * FS * 1.2) / 2 + FS * 0.35, 'middle')}</g>`;
      } else out += textBlock(wrap(el.name, b.w - 10).slice(0, 1), cx, b.y + band / 2 + FS * 0.35, 'middle');
    }
    return out;
  }
  if (tag === 'textAnnotation') {
    const text = el.text || el.name;
    return `<path d="M${b.x + 12} ${b.y} H${b.x} V${b.y + b.h} H${b.x + 12}" fill="none" ${stroke(1)}/>` + textBlock(wrap(text, b.w - 12).slice(0, Math.max(1, Math.floor(b.h / (FS * 1.2)))), b.x + 7, b.y + FS, 'start');
  }
  if (tag === 'group') {
    return `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="10" ry="10" fill="none" ${stroke(1.5, 'stroke-dasharray="10 4 2 4"')}/>` + (el.name ? textBlock([el.name], cx, b.y + 14, 'middle') : '');
  }
  if (tag === 'dataObjectReference' || tag === 'dataObject' || tag === 'dataInput' || tag === 'dataOutput') {
    const fold = Math.min(10, b.w / 3);
    return `<path d="M${b.x} ${b.y} H${b.x + b.w - fold} L${b.x + b.w} ${b.y + fold} V${b.y + b.h} H${b.x} Z" fill="#fff" ${stroke(1.5)}/><path d="M${b.x + b.w - fold} ${b.y} V${b.y + fold} H${b.x + b.w}" fill="none" ${stroke(1.5)}/>` + outside(el.name, s);
  }
  if (tag === 'dataStoreReference' || tag === 'dataStore') {
    const ry = Math.min(8, b.h / 5);
    return `<path d="M${b.x} ${b.y + ry} Q${cx} ${b.y - ry} ${b.x + b.w} ${b.y + ry} V${b.y + b.h - ry} Q${cx} ${b.y + b.h + ry} ${b.x} ${b.y + b.h - ry} Z" fill="#fff" ${stroke(1.5)}/><path d="M${b.x} ${b.y + ry + 5} Q${cx} ${b.y + ry * 3 - 1} ${b.x + b.w} ${b.y + ry + 5}" fill="none" ${stroke(1)}/>` + outside(el.name, s);
  }
  // unbekanntes Element: schlichter Kasten mit Name
  return `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="#fff" ${stroke(1, 'stroke-dasharray="3 3"')}/>${centered(el.name, b)}`;
}

function drawEdge(e: Edge, diagram: Diagram): string {
  const { el, pts } = e;
  const tag = el.tag;
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x} ${y}`).join(' ');
  let out = '';
  const last = pts[pts.length - 1];
  const prev = pts[pts.length - 2];
  const first = pts[0];
  const ang = Math.atan2(last[1] - prev[1], last[0] - prev[0]);
  const arrow = (open: boolean) => {
    const a = 9, w = 0.42;
    const p1 = [last[0] - a * Math.cos(ang - w), last[1] - a * Math.sin(ang - w)];
    const p2 = [last[0] - a * Math.cos(ang + w), last[1] - a * Math.sin(ang + w)];
    return `<path d="M${p1[0]} ${p1[1]} L${last[0]} ${last[1]} L${p2[0]} ${p2[1]}${open ? '' : ' Z'}" fill="${open ? 'none' : INK}" ${stroke(1.2)}/>`;
  };
  if (tag === 'sequenceFlow') {
    out += `<path d="${d}" fill="none" ${stroke(1.5)}/>`;
    out += arrow(false);
    const src = diagram.els.get(attr(el.o, 'sourceRef') ?? '');
    if (src && el.o.conditionExpression && !GATES.has(src.tag)) {
      const a2 = Math.atan2(pts[1][1] - first[1], pts[1][0] - first[0]);
      const c = [first[0] + 6 * Math.cos(a2), first[1] + 6 * Math.sin(a2)];
      out += `<path d="M${first[0]} ${first[1]} L${c[0] + 4 * Math.cos(a2 + 1.57)} ${c[1] + 4 * Math.sin(a2 + 1.57)} L${first[0] + 12 * Math.cos(a2)} ${first[1] + 12 * Math.sin(a2)} L${c[0] - 4 * Math.cos(a2 + 1.57)} ${c[1] - 4 * Math.sin(a2 + 1.57)} Z" fill="#fff" ${stroke(1)}/>`;
    }
    if (src && attr(src.o, 'default') === el.id) {
      const a2 = Math.atan2(pts[1][1] - first[1], pts[1][0] - first[0]);
      const m = [first[0] + 12 * Math.cos(a2), first[1] + 12 * Math.sin(a2)];
      out += `<path d="M${m[0] - 4 * Math.cos(a2 - 1.0)} ${m[1] - 4 * Math.sin(a2 - 1.0)} L${m[0] + 4 * Math.cos(a2 - 1.0)} ${m[1] + 4 * Math.sin(a2 - 1.0)}" ${stroke(1.2)}/>`;
    }
  } else if (tag === 'messageFlow') {
    out += `<path d="${d}" fill="none" ${stroke(1.5, 'stroke-dasharray="6 5"')}/>`;
    out += `<circle cx="${first[0]}" cy="${first[1]}" r="4" fill="#fff" ${stroke(1.2)}/>`;
    out += arrow(true).replace('fill="none"', 'fill="#fff"');
  } else {
    // Assoziation / Datenfluss: gepunktet
    out += `<path d="${d}" fill="none" ${stroke(1.2, 'stroke-dasharray="1 4" stroke-linecap="round"')}/>`;
    if (tag === 'dataOutputAssociation' || tag === 'dataInputAssociation' || attr(el.o, 'associationDirection') === 'One') out += arrow(true);
  }
  if (el.name) {
    let lb = e.label;
    if (!lb) {
      // Mitte des längsten Abschnitts
      let best = 0, mx = pts[0][0], my = pts[0][1];
      for (let i = 1; i < pts.length; i++) {
        const len = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        if (len > best) { best = len; mx = (pts[i][0] + pts[i - 1][0]) / 2; my = (pts[i][1] + pts[i - 1][1]) / 2; }
      }
      lb = { x: mx - 40, y: my - 22, w: 80, h: 20 };
    }
    out += textBlock(wrap(el.name, Math.max(lb.w, 70)), lb.x + lb.w / 2, lb.y + FS, 'middle');
  }
  return out;
}

/** Diagramm als eigenständiges SVG (Breite/Höhe in Diagramm-Einheiten) */
export function bpmnToSvg(xml: string): { svg: string; width: number; height: number } {
  const dg = parseBpmn(xml);
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const grow = (x: number, y: number) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); };
  for (const s of dg.shapes) {
    grow(s.b.x, s.b.y);
    grow(s.b.x + s.b.w, s.b.y + s.b.h);
    if (s.label) { grow(s.label.x, s.label.y); grow(s.label.x + s.label.w, s.label.y + s.label.h); }
    else if (EVENTS.has(s.el.tag) || GATES.has(s.el.tag) || s.el.tag.startsWith('data')) grow(s.b.x - 20, s.b.y + s.b.h + 34);
  }
  for (const e of dg.edges) for (const [x, y] of e.pts) grow(x, y);
  const pad = 14;
  x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const area = (s: Shape) => s.b.w * s.b.h;
  const container = (s: Shape) => ['participant', 'lane', 'group'].includes(s.el.tag) || (SUBS.has(s.el.tag) && s.expanded);
  const back = dg.shapes.filter(container).sort((a, b) => area(b) - area(a));
  const front = dg.shapes.filter((s) => !container(s));
  // Pools vor Bahnen, große vor kleinen; Anmerkungen zuletzt
  const body = [
    ...back.map(drawShape),
    ...dg.edges.map((e) => drawEdge(e, dg)),
    ...front.filter((s) => s.el.tag !== 'textAnnotation').map(drawShape),
    ...front.filter((s) => s.el.tag === 'textAnnotation').map(drawShape),
  ].join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x0} ${y0} ${w} ${h}">${body}</svg>`;
  return { svg, width: w, height: h };
}

/** Beschriftungen der Aufgaben in Lesereihenfolge (links → rechts, oben → unten) – für Kurzfassungen und Tests */
export function bpmnTaskNames(xml: string): string[] {
  const dg = parseBpmn(xml);
  return dg.shapes
    .filter((s) => TASKS.has(s.el.tag) || SUBS.has(s.el.tag))
    .sort((a, b) => a.b.x - b.b.x || a.b.y - b.b.y)
    .map((s) => s.el.name)
    .filter(Boolean);
}
