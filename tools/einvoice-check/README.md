# E-Rechnung prüfen

Prüft XRechnung (CII) und ZUGFeRD-PDFs mit denselben Regeln wie die öffentlichen Prüfstellen:
XML-Schema UN/CEFACT CII D16B, EN 16931 (CEN, `validation-1.3.17`) und XRechnung 3.0.2 (KoSIT, `v2.6.0`).

```sh
pip install saxonche lxml pypdf
python3 -I tools/einvoice-check/check.py Rechnung_RE-2026-00001.pdf XRechnung_RE-2026-00002.xml
```

Beim ersten Lauf werden die Regeln nach `~/.cache/kraken-einvoice` geklont (anderer Ort: `KRAKEN_EINVOICE_CACHE`).
`KRAKEN_EINVOICE_JSON=1` gibt das Ergebnis als JSON aus. Exit-Code 1, wenn eine Rechnung ungültig ist.

Der API-Testlauf (`npm test`) prüft damit alle gebuchten Rechnungen und Gutschriften, sobald das Werkzeug eingerichtet ist
(`EINVOICE_CHECK=1` erzwingt den Test). Die PDF/A-3-Konformität des PDFs selbst prüft dieses Werkzeug nicht – dafür veraPDF.
