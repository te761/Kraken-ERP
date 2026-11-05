#!/usr/bin/env python3
"""
E-Rechnung prüfen wie die öffentlichen Prüfstellen – mit den offiziellen Regeln:

  1. XML-Schema UN/CEFACT CII D16B (aus dem EN-16931-Projekt der EU)
  2. EN 16931 Geschäftsregeln (CEN/TC 434, fertig übersetzte XSLT, Tag validation-1.3.17)
  3. XRechnung-CIUS (KoSIT, Schematron, Tag v2.6.0 = XRechnung 3.0.2)

Aufruf:  python3 -I tools/einvoice-check/check.py rechnung.xml|rechnung.pdf [...]
Voraussetzungen: git, pip install saxonche lxml pypdf (Saxon-HE MPL-2.0, lxml BSD, pypdf BSD).
Die Regeln werden beim ersten Lauf nach ~/.cache/kraken-einvoice geklont (nur lesen, nichts ausführen).
Ergebnis: je Datei OK oder die Liste der Verstöße (fatal = ungültig, warning = Hinweis). Exit-Code 1 bei Fehlern.

Kein Ersatz für den KoSIT-Validator, aber dieselben Regeln. PDF: die eingebettete XML wird geprüft;
die PDF/A-3-Konformität selbst prüft dieses Werkzeug nicht (dafür veraPDF).
"""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

from lxml import etree
from saxonche import PySaxonProcessor

CACHE = Path(os.environ.get('KRAKEN_EINVOICE_CACHE', Path.home() / '.cache' / 'kraken-einvoice'))
REPOS = {
    'en16931': ('https://github.com/ConnectingEurope/eInvoicing-EN16931.git', 'validation-1.3.17'),
    'xrechnung': ('https://github.com/itplr-kosit/xrechnung-schematron.git', 'v2.6.0'),
}
SCH = 'http://purl.oclc.org/dsdl/schematron'
XSL = 'http://www.w3.org/1999/XSL/Transform'


def fetch_rules():
    for name, (url, tag) in REPOS.items():
        target = CACHE / f'{name}-{tag}'
        if not target.exists():
            CACHE.mkdir(parents=True, exist_ok=True)
            subprocess.run(['git', '-c', 'advice.detachedHead=false', 'clone', '-q', '--depth', '1', '--branch', tag, url, str(target)], check=True)
    return CACHE / f"en16931-{REPOS['en16931'][1]}", CACHE / f"xrechnung-{REPOS['xrechnung'][1]}"


def compile_schematron(sch_path: Path) -> str:
    """Schematron (queryBinding xslt2) → XSLT 2.0. Gleiche Semantik wie der ISO-Skeleton:
    je Muster passt auf einen Knoten nur die erste Regel; assert meldet bei falsch, report bei wahr."""
    tree = etree.parse(str(sch_path))
    root = tree.getroot()
    # include auflösen
    for inc in root.iter(f'{{{SCH}}}include'):
        sub = etree.parse(str((sch_path.parent / inc.get('href')).resolve())).getroot()
        inc.getparent().replace(inc, sub)
    ns = {n.get('prefix'): n.get('uri') for n in root.iter(f'{{{SCH}}}ns')}
    ns.setdefault('xs', 'http://www.w3.org/2001/XMLSchema')
    ns.setdefault('xr', 'xrechnung')
    ns.setdefault('u', 'utils')
    out = [
        '<xsl:stylesheet version="2.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform" '
        + ' '.join(f'xmlns:{p}="{u}"' for p, u in ns.items())
        + ' exclude-result-prefixes="#all">',
        '<xsl:output method="xml" indent="no"/>',
    ]
    # eigene Funktionen unverändert übernehmen
    for f in root.iter(f'{{{XSL}}}function'):
        out.append(etree.tostring(f, encoding='unicode', with_tail=False))
    patterns = list(root.iter(f'{{{SCH}}}pattern'))
    # Variablen auf Schema- und Musterebene werden global
    for let in root.iter(f'{{{SCH}}}let'):
        parent = let.getparent()
        if parent.tag in (f'{{{SCH}}}schema', f'{{{SCH}}}pattern'):
            out.append(f'<xsl:variable name="{let.get("name")}" select="{_attr(let.get("value"))}"/>')

    out.append('<xsl:template match="/"><r>')
    for i, _ in enumerate(patterns):
        out.append(f'<xsl:apply-templates select="/" mode="p{i}"/>')
    out.append('</r></xsl:template>')

    for i, p in enumerate(patterns):
        rules = list(p.iter(f'{{{SCH}}}rule'))
        for j, rule in enumerate(rules):
            out.append(f'<xsl:template match="{_attr(rule.get("context"))}" mode="p{i}" priority="{1000 - j}">')
            for let in rule.findall(f'{{{SCH}}}let'):
                out.append(f'<xsl:variable name="{let.get("name")}" select="{_attr(let.get("value"))}"/>')
            for check in rule:
                if check.tag not in (f'{{{SCH}}}assert', f'{{{SCH}}}report'):
                    continue
                test = check.get('test')
                cond = f'not({test})' if check.tag.endswith('assert') else f'({test})'
                out.append(
                    f'<xsl:if test="{_attr(cond)}"><e id="{_attr(check.get("id") or "")}" flag="{_attr(check.get("flag") or "fatal")}" '
                    'loc="{path()}">' + _message(check) + '</e></xsl:if>'
                )
            out.append(f'<xsl:apply-templates select="@*|*" mode="p{i}"/></xsl:template>')
        out.append(f'<xsl:template match="*|@*|/" mode="p{i}" priority="-10"><xsl:apply-templates select="@*|*" mode="p{i}"/></xsl:template>')
    out.append('</xsl:stylesheet>')
    return '\n'.join(out)


def _attr(s: str) -> str:
    return (s or '').replace('&', '&amp;').replace('"', '&quot;').replace('<', '&lt;')


def _message(el) -> str:
    parts = [_text(el.text)]
    for child in el:
        if child.tag == f'{{{SCH}}}value-of':
            parts.append(f'<xsl:value-of select="{_attr(child.get("select"))}"/>')
        elif child.tag == f'{{{SCH}}}name':
            parts.append(f'<xsl:value-of select="name({_attr(child.get("path") or ".")})"/>')
        parts.append(_text(child.tail))
    return ''.join(parts)


def _text(s):
    return (s or '').replace('&', '&amp;').replace('<', '&lt;')


def extract_xml(path: Path) -> bytes:
    data = path.read_bytes()
    if not data.startswith(b'%PDF'):
        return data
    from pypdf import PdfReader  # BSD-3

    reader = PdfReader(str(path))
    for name, contents in reader.attachments.items():
        if re.match(r'^(factur-x|zugferd-invoice|xrechnung)\.xml$', name, re.I):
            return contents[0]
    raise SystemExit(f'{path}: keine eingebettete Rechnungs-XML gefunden')


def run_xslt(proc, xslt_text_or_file, xml_bytes):
    xp = proc.new_xslt30_processor()
    if isinstance(xslt_text_or_file, Path):
        exe = xp.compile_stylesheet(stylesheet_file=str(xslt_text_or_file))
    else:
        exe = xp.compile_stylesheet(stylesheet_text=xslt_text_or_file)
    with tempfile.NamedTemporaryFile(suffix='.xml', delete=False) as f:
        f.write(xml_bytes)
        name = f.name
    try:
        return exe.transform_to_string(source_file=name)
    finally:
        os.unlink(name)


def svrl_errors(svrl: str):
    doc = etree.fromstring(svrl.encode('utf-8'))
    res = []
    for fa in doc.iter('{http://purl.oclc.org/dsdl/svrl}failed-assert', '{http://purl.oclc.org/dsdl/svrl}successful-report'):
        text = ''.join(fa.itertext()).strip()
        res.append({'rule': fa.get('id') or '', 'flag': fa.get('flag') or 'fatal', 'where': fa.get('location') or '', 'text': ' '.join(text.split())})
    return res


def own_errors(out: str):
    doc = etree.fromstring(out.encode('utf-8'))
    return [{'rule': e.get('id'), 'flag': e.get('flag'), 'where': e.get('loc'), 'text': ' '.join(''.join(e.itertext()).split())} for e in doc]


def main(files):
    en, xr = fetch_rules()
    xsd_path = next((en / 'cii' / 'schema').rglob('uncoupled clm/CII/uncefact/data/standard/CrossIndustryInvoice_100pD16B.xsd'))
    schema = etree.XMLSchema(etree.parse(str(xsd_path)))
    en_xslt = en / 'cii' / 'xslt' / 'EN16931-CII-validation.xslt'
    xr_xslt = compile_schematron(xr / 'src' / 'validation' / 'schematron' / 'cii' / 'XRechnung-CII-validation.sch')
    failed = False
    report = []
    with PySaxonProcessor(license=False) as proc:
        for f in files:
            xml = extract_xml(Path(f))
            errors = []
            doc = etree.fromstring(xml)
            if not schema.validate(doc):
                errors += [{'rule': 'XSD', 'flag': 'fatal', 'where': f'Zeile {e.line}', 'text': e.message} for e in schema.error_log]
            errors += svrl_errors(run_xslt(proc, en_xslt, xml))
            errors += own_errors(run_xslt(proc, xr_xslt, xml))
            fatal = [e for e in errors if e['flag'] in ('fatal', 'error')]
            failed |= bool(fatal)
            report.append({'file': f, 'valid': not fatal, 'errors': errors})
    if os.environ.get('KRAKEN_EINVOICE_JSON'):
        print(json.dumps(report, ensure_ascii=False, indent=1))
    else:
        for r in report:
            print(f"{r['file']}: {'OK' if r['valid'] else 'UNGÜLTIG'}")
            for e in r['errors']:
                print(f"  [{e['flag']}] {e['rule']}: {e['text']}  ({e['where']})")
    return 1 if failed else 0


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    sys.exit(main(sys.argv[1:]))
