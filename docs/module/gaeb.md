## Gegliederte Angebote und GAEB

Angebote im Bau sind selten eine flache Liste. Ausschreibungen kommen als **Leistungsverzeichnis (LV)** mit Titeln,
Ordnungszahlen (OZ) und Langtexten, meist als GAEB-Datei. Kraken kann beides:

- eigene Angebote mit **Überschriften** (Titel, Lose, Untertitel) und **Hinweistexten** gliedern;
- ein **GAEB-LV einlesen** (X83, auch X81–X86), die Preise eintragen und das Angebot als **GAEB-Angebotsabgabe (X84)**
  zurückgeben.

### Überschriften und Hinweistexte

Jede Auftragsposition hat eine **Zeilenart**:

| Zeilenart | Wofür | Menge und Preis |
| --- | --- | --- |
| Position | Leistung mit Menge, Einheit und Einzelpreis (wie bisher) | ja |
| Überschrift (Titel/Los) | gliedert das Angebot; mit **Gliederungsebene** (1 = Titel/Los, 2 = Untertitel …) | nein |
| Hinweistext | Vorbemerkung oder Hinweis zwischen den Positionen | nein |

- Die Reihenfolge ergibt sich aus „Reihenfolge“, bei gleichem Wert aus der Anlage. Eine Position gehört zur
  Überschrift darüber.
- Überschriften und Hinweise haben weder Menge noch Preis. Was dort eingetragen wird, verwirft Kraken. Die Datenbank
  sorgt dafür, dass sie nie aufgemessen oder berechnet werden. Ist eine Position schon aufgemessen oder berechnet, kann
  sie keine Überschrift mehr werden.
- **OZ**: die Ordnungszahl wie im Leistungsverzeichnis, z. B. `01.02.0010`. Ohne OZ nummeriert Kraken fortlaufend:
  - Titel: 1, 2, 3;
  - Untertitel: 1.1, 1.2;
  - Positionen darin: 1.1.1, 1.1.2 usw.
- **Langtext**: steht im Angebot unter der Beschreibung (Kurztext). „Langtexte drucken“ am Auftrag (Abschnitt
  Positionen) ausschalten ergibt ein **Kurztext-Angebot**.
  Immer gleiche Langtexte kommen über **Textbaustein einfügen** in die Position
  (siehe [Preislisten und Textbausteine](preislisten-textbausteine.md)).

**Im PDF** (Angebot und Auftragsbestätigung):

- Titel stehen fett, nach jedem Titel folgt seine Zwischensumme.
- Hinweistexte stehen kursiv.
- Bei mehreren Titeln steht vor der Summe eine **Zusammenstellung** der Titel.
- Wahl- und Bedarfspositionen bleiben an ihrem Platz, mit dem Betrag in Klammern. Sie zählen nicht zur Summe.
- Angebote ohne Überschriften und ohne OZ sehen aus wie bisher, mit Wahlpositionen als eigenem Block „W1, W2 …“.

**Rechnungen und Aufmaße** übernehmen nur echte Positionen. Hat die Position eine OZ, steht sie vor dem Text, z. B.
„01.01.0010 Baugrube ausheben“. So passen Rechnung und Aufmaß zum LV des Auftraggebers. In der Auswahl der
Auftragsposition im Aufmaß erscheinen keine Überschriften.

### Leistungsverzeichnis-Seite

„**Leistungsverzeichnis**“ am Auftrag öffnet das Angebot als gegliederte Liste:

- OZ, Kurztext, Menge, Einheit, Einheitspreis und Gesamtbetrag;
- Summen je Titel und die Zusammenstellung.

Im Angebot (Entwurf oder versendet) lassen sich die **Einheitspreise direkt eintragen**:

- **Enter** oder **↓** springt zur nächsten Position, **↑** zur vorigen.
- Gespeichert wird beim Verlassen des Felds, mit Verlauf wie bei jeder Änderung.
- Preise gehen deutsch (1.234,50) oder mit Punkt (1234.5).
- „Nur Positionen ohne Preis“ zeigt, was noch fehlt.
- „Langtexte zeigen“ blendet die Langtexte ein.

### GAEB-LV einlesen

1. Angebot anlegen (Kunde = Auftraggeber). Die GAEB-Datei (z. B. `LV.X83`) unter „Fotos und Dateien“ hinzufügen.
2. „**GAEB-LV einlesen**“. Gelesen wird die neueste GAEB-Datei am Angebot. Hat das Angebot schon Positionen, ist
   „Vorhandene Positionen ersetzen“ anzukreuzen. Sie werden dann gelöscht, z. B. für ein korrigiertes LV.
3. Die LV-Seite öffnet sich. Preise eintragen und prüfen; „PDF“ zeigt das Angebot.

Was übernommen wird:

| GAEB | wird in Kraken |
| --- | --- |
| Titel, Lose (BoQCtgy) | Überschrift mit Ebene und OZ |
| Position (Item) | Position mit OZ, Kurztext (Beschreibung), Langtext, Menge, Einheit und, falls in der Datei, Einheitspreis |
| Hinweistext (Remark), Ausführungsbeschreibung | Hinweistext |
| Bedarfsposition ohne Gesamtbetrag, Wahlposition (Alternative) | Wahlposition: nicht in der Summe |
| Zuschlagsposition | Hinweistext „Zuschlagsposition: …“, bitte von Hand bewerten |
| Projektname | Bezeichnung des Angebots (wenn leer) |

Zu den übrigen Angaben:

- **Einheiten** werden den Einheiten in Kraken zugeordnet:
  - m3 → m³, St → Stk, Std → h, lfm → m, psch, t usw.
  - Unbekannte Einheiten bleiben leer. Im Angebot steht dann die Einheit aus dem LV. Die Meldung nennt sie.
- **Mengen** mit drei Nachkommastellen rundet Kraken auf zwei. Die Angebotsabgabe rechnet trotzdem mit der genauen Menge
  aus dem LV. Die Meldung nennt, wie viele Mengen gerundet wurden.
- Die Abrechnung des Angebots wird „Nach Aufmaß (Einheitspreise)“.

**Unterstützt:** GAEB DA XML 3.0 bis 3.3, Phasen X81 bis X86. Abgelehnt, jeweils mit Meldung:

- GAEB 90 und GAEB 2000 (`.D83`, `.P83`). Bitte beim Auftraggeber eine X83 anfordern; jede AVA-Software kann sie
  erzeugen.
- DA XML 2.x.
- Dateien mit DTD.
- Andere Phasen, z. B. X89 Rechnung.

### Angebotsabgabe (X84)

„**GAEB-Angebot (X84)**“ (im Angebot, Entwurf oder versendet) erzeugt die Datei für die Abgabe. Sie wird
heruntergeladen und hängt am Angebot („GAEB-Angebot AN-….X84“). Inhalt:

- **IDs, OZ und Gliederung** der eingelesenen Datei. So ordnet die AVA-Software des Auftraggebers jeden Preis seiner
  Position zu.
- DA-XML-Version: dieselbe wie im LV.
- Je Position **Einheitspreis** und **Gesamtbetrag**; je Titel und für das LV die **Summe**.
- Wahl- und Bedarfspositionen mit Preis, aber ohne Summe.
- Als Bieter Name, Anschrift, Telefon, E-Mail und USt-IdNr. des Unternehmens. Die Vergabenummer kommt aus dem LV.

Zwei Abweichungen von der Angebotssumme sind möglich; die Meldung weist dann darauf hin:

- Der Gesamtbetrag wird mit der **genauen Menge aus dem LV** gerechnet.
- Ein **Rabatt** einer Position ist im Einheitspreis schon abgezogen.

Die AVA-Software rechnet genauso.

**Nicht enthalten:**

- Texte (eine Angebotsabgabe wiederholt das LV nicht);
- Hinweistexte;
- **Bieterangaben** wie Fabrikat oder Typ (Textergänzungen). Bitte gesondert angeben.

**Auch ohne eingelesenes LV** lässt sich eine X84 erzeugen, z. B. wenn ein Auftraggeber GAEB verlangt. Die Gliederung
kommt dann aus den Überschriften. Dafür müssen alle Positionen gleich tief stehen: entweder alle unter einer Überschrift
gleicher Ebene oder alle ohne Überschrift. Sonst nennt die Meldung die Position, die aus der Reihe fällt.

### Technik

- `apps/api/src/billing/gaeb.ts`: Lesen und Schreiben. Gelesen wird ohne DTD und Entitäten, Textauszeichnungen
  (Absätze, Zeilenumbrüche) werden zu Klartext.
- `billing/structure.ts`: Gliederung, OZ und Summen. Dieselbe Rechnung gilt für PDF, LV-Seite und X84.
- `billing/lv.controller.ts`: `GET /api/sale-orders/:id/lv`.
- Datenbank (Migration 0164):
  - Spalten `display_type`, `position_no`, `long_text`, `level` und `gaeb` an den Auftragspositionen;
  - `gaeb` (Kopf des LV) und `print_long_text` am Auftrag;
  - Prüfungen gegen Aufmaß und Rechnung auf Überschriften.
