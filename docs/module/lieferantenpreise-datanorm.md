## Lieferantenpreise und Datanorm

Großhändler liefern ihre Artikel und Preise als **Datanorm**: Artikelnummer, Kurz- und Langtext, Einheit, Listenpreis,
Rabattgruppe, EAN. Kraken liest Datanorm 4 ein und führt je Produkt die Preise mehrerer Lieferanten. Der Einkauf bestellt
mit dem Preis und der Artikelnummer des Lieferanten.

### Lieferantenartikel

Einkauf › **Lieferantenartikel** sind die Artikel aller Lieferanten.

- **Mit Produkt verknüpft** ist ein Lieferantenartikel ein **Lieferantenpreis** des Produkts. Das Produktformular zeigt
  sie unter „Lager und Einkauf“.
- **Ohne Produkt** ist er ein **Katalogartikel**, z. B. aus Datanorm. Er bleibt im Katalog, bis er gebraucht wird.

Der **Einkaufspreis je Einheit** wird berechnet:

| Preis aus | Rechnung |
| --- | --- |
| Nettopreis des Lieferanten | Nettopreis ÷ Preiseinheit |
| Listenpreis mit Rabatt des Artikels | Listenpreis × (1 − Rabatt aus dem Preissatz) ÷ Preiseinheit |
| Listenpreis mit Rabatt der Rabattgruppe | Listenpreis × (1 − Rabatt der Rabattgruppe) ÷ Preiseinheit |
| Listenpreis ohne Rabatt | Listenpreis ÷ Preiseinheit: der Rabatt der Rabattgruppe fehlt |

Dazu:

- **Preiseinheit:** Preise gelten je 1, 10, 100 oder 1000 Einheiten. Kabel kostet z. B. 89,50 € je 100 m, mit 45 % Rabatt
  also 0,4923 €/m.
- **Nachkommastellen:** Einkaufspreise haben bis zu 4. Das gilt auch für den Einkaufspreis des Produkts und den
  Einzelpreis in Bestellungen.
- **Von Hand:** Lieferantenpreise lassen sich auch so eintragen, am Produkt unter „Lieferantenartikel hinzufügen“.
  Lieferant und Nettopreis reichen; die Bezeichnung kommt vom Produkt.

**Rabattgruppen** stehen am Lieferanten (Kontakt › Verkauf & Einkauf, wenn „Lieferant“ angekreuzt ist). Sie kommen aus
der Datei DATANORM.RAB oder werden von Hand eingetragen. Ein negativer Rabatt ist ein Zuschlag. Ändert sich ein Rabatt,
rechnet Kraken sofort alle Artikel dieser Gruppe neu.

### Hauptlieferant und Einkaufspreis des Produkts

- Der **Hauptlieferant** eines Produkts ist der Lieferant, bei dem beim Beschaffen bestellt wird.
  Der erste Lieferant, mit dem ein Produkt verknüpft wird, wird automatisch Hauptlieferant.
- Hat der Hauptlieferant einen Preis für das Produkt, ist dieser Preis der **Einkaufspreis** des Produkts.
- Kraken führt den Einkaufspreis nach: bei einem neuen Datanorm-Preis, einem geänderten Rabatt und beim Wechsel des
  Hauptlieferanten. Hat das Produkt keine Lieferantenpreise, bleibt der Einkaufspreis wie eingetragen.
- Hat ein Lieferant mehrere Artikel für ein Produkt (z. B. Ring und Trommel), gilt der mit der kleinsten
  „Reihenfolge“, bei gleicher Reihenfolge der günstigste.

### Datanorm einlesen

1. Einkauf › **Datanorm-Importe** › Neu und den Lieferanten wählen.
2. Unter „Fotos und Dateien“ die Dateien des Großhändlers hinzufügen, einzeln oder als ZIP, wie sie kommen:

   | Datei | Inhalt |
   | --- | --- |
   | `DATANORM.001` (…`.002`) | Artikel mit Texten, Einheit, Preis, Rabattgruppe, EAN |
   | `DATPREIS.001` | neue Preise, auch ohne Artikeldatei |
   | `DATANORM.WRG` | Namen der Warengruppen |
   | `DATANORM.RAB` | Rabatt je Rabattgruppe (Ihre Konditionen) |

3. Optional **neue Artikel als Produkte anlegen**, mit Produktart, Kategorie und Aufschlag für den Verkaufspreis. Ohne
   den Haken bleiben neue Artikel im Katalog.
4. „**Einlesen**“. Die Meldung und der Verlauf nennen, was geschehen ist:
   - Artikel neu oder aktualisiert;
   - Preise und Rabattgruppen;
   - mit Produkten verknüpfte Artikel.

   Sie nennen auch **Rabattgruppen ohne Rabatt**. Deren Artikel stehen zum Listenpreis. Den Rabatt am Lieferanten
   nachtragen; die Preise werden dann sofort neu gerechnet. „Artikel anzeigen“ listet die Artikel dieser Lieferung.

Was beim Einlesen geschieht:

- **Artikel** werden nach Lieferant und Artikelnummer angelegt oder aktualisiert. Fehlt einem Artikel in der Lieferung
  der Preis, bleibt sein bisheriger. Ein **Löschsatz** archiviert den Artikel; eine Verknüpfung mit einem Produkt bleibt.
- **Preissätze** gelten vor dem Preis der Artikeldatei. Rabatt, Multiplikator und Teuerungszuschlag werden
  nacheinander angewandt. Preise für Artikel, die es noch nicht gibt, werden übergangen; die Meldung zählt sie.
- **Verknüpfen per EAN:** Hat ein vorhandenes Produkt die EAN des Artikels als Barcode, wird der Artikel sein
  Lieferantenpreis.
- **Texte und Zeichensatz:** Kurztext 1 und 2 werden die Bezeichnung (Textkennzeichen beachtet). Die Langtexte (T- und
  D-Sätze) werden der Langtext. Der Zeichensatz (DOS/CP850, Windows-1252 oder UTF-8) wird erkannt, Umlaute stimmen.
- Ein eingelesener Import ist gesperrt und lässt sich nur archivieren. Eine neue Lieferung bekommt einen neuen Import.

**Als Produkt übernehmen:** Katalogartikel in der Liste auswählen und „Als Produkt übernehmen“. Auch einzeln am Artikel.

- Das Produkt bekommt Bezeichnung, Artikelnummer als interne Referenz, EAN als Barcode (wenn frei) und den Langtext.
- Einheit ist die des Lieferanten. Fehlt sie in Kraken (Rolle, Ring, Beutel, Karton …), wird sie angelegt.
- Verkaufspreis: Einkaufspreis plus Aufschlag, ohne Aufschlag der Listenpreis. Fehlt beides, ist er 0, bitte
  eintragen.

**Grenzen:**

- Kraken liest nur **Datanorm 4**. Datanorm 3 und Datanorm 5 werden mit Meldung abgelehnt. Bitte Datanorm 4
  anfordern; das liefert jeder Großhändler.
- Nur Euro-Preise.
- Höchstens 300.000 Artikel und 400 MB entpackt je Lieferung. Anhänge dürfen höchstens 15 MB groß sein, also bitte
  als ZIP. Größere Kataloge nach Warengruppen aufgeteilt anfordern.
- Metallzuschläge (Kupfer-Notierung), Werkspreise und Staffelpreise übernimmt Kraken nicht.
- Kraken rechnet nicht zwischen Einheiten um. Verkauft der Lieferant Ringe, das Produkt wird aber in Metern geführt,
  den Preis je Meter von Hand eintragen.

### Im Einkauf

- **Bestellposition:** Ohne eingetragenen Preis gilt der Preis des Lieferanten der Bestellung, sonst der
  Einkaufspreis des Produkts.
- **Bestellung als PDF:** Sie zeigt die **Artikelnummer des Lieferanten**, sonst die interne Referenz.
- **Beschaffen** (Materialanforderung): Bestellt wird beim Hauptlieferanten. Ohne Hauptlieferant wird beim
  günstigsten Lieferanten mit Preis bestellt, jeweils mit dessen Preis.

### Technik

- `apps/api/src/stock/datanorm.ts`: Lesen (V, A, B, P, T, D, R, S), ZIP, Zeichensatz, Übernahme, Produkte anlegen.
- `models/supplier.ts`: Lieferantenartikel, Rabattgruppen, Datanorm-Import.
- Migration 0165:
  - Einkaufspreis je Einheit;
  - Einkaufspreis des Produkts = Preis des Hauptlieferanten;
  - Neuberechnung bei geänderten Rabattgruppen;
  - Sperre eingelesener Importe;
  - `products.cost_price` mit 4 Nachkommastellen.
- Rollen: **Einkauf** und **Stammdatenpflege** pflegen Lieferantenpreise und lesen Datanorm ein. **Lager**,
  **Disposition**, **Faktura** und der Dienstzugang (API) lesen die Lieferantenpreise.
- Neu im Rahmen: Aktionen für **mehrere ausgewählte Datensätze** in der Liste (`bulk: true` an der Aktion). Jeder
  Datensatz läuft für sich; was scheitert, meldet die Liste.
