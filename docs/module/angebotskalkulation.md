## Angebotskalkulation

Was kostet eine Position, und welcher Einheitspreis deckt Gemeinkosten, Wagnis und Gewinn? Die Angebotskalkulation
rechnet je Angebotsposition die **Einzelkosten der Teilleistung** – Lohn in Stunden, Stoffe, Geräte, Sonstiges und
Nachunternehmer – und schlägt die Zuschläge eines **Kalkulationsschemas** auf (Zuschlagskalkulation mit vorbestimmten
Zuschlägen). Ergebnis: ein kalkulierter Einheitspreis je Position, die Stunden und der Deckungsbeitrag des Angebots und
Preisblätter angelehnt an die Formblätter 221 und 223 des Vergabehandbuchs. Mit der Beauftragung wird die Kalkulation
festgeschrieben – als **Urkalkulation**, auf der sich Nachtragspreise aufbauen lassen.

Eigenes Modul **Angebotskalkulation** (Einstellungen › Module), App **Faktura**: Menüpunkt Kalkulationsschemata; am
Angebot der Abschnitt **Kalkulation**, an jeder Position die Ansätze.

### Kalkulationsschema

Faktura › **Kalkulationsschemata** › Anlegen.

| Feld | Bedeutung |
| --- | --- |
| Name | z. B. „Standard 2027“ oder „Öffentliche Ausschreibungen“ |
| Vorgabe für neue Angebote | eines je Unternehmen; ein neues als Vorgabe löst das bisherige ab. Ohne Unternehmen gilt das Schema für alle |
| Mittellohn je Stunde | durchschnittlicher Stundenlohn der Kolonne einschließlich Lohnnebenkosten, ohne Zuschläge. **Leer = Kostensatz des Unternehmens** (derselbe wie in der [Nachkalkulation](nachkalkulation.md)) |
| Zuschläge je Kostenart | für Lohn, Stoffe, Geräte und Sonstiges/Nachunternehmer jeweils Baustellengemeinkosten, Allgemeine Geschäftskosten sowie Wagnis und Gewinn in %; die Summe rechnet Kraken |

Beispiel Lohn: Mittellohn 48,00 €, Zuschläge 10 % + 12 % + 8 % = 30 % → Kalkulationslohn (Verrechnungslohn) 62,40 € je
Stunde.

### Ansätze je Position

Ein neues Angebot bekommt das Vorgabeschema seines Unternehmens; im Abschnitt **Kalkulation** lässt es sich wechseln
oder leeren (dann: Kostensatz des Unternehmens, keine Zuschläge).

An jeder Position (nicht an Überschriften und Hinweisen) stehen unter **Kalkulation** die Ansätze – immer **je Einheit
der Position**:

| Kostenart | Menge je Einheit | Kosten je Einheit |
| --- | --- | --- |
| Lohn | Stunden, z. B. 0,25 Std je m | leer = Mittellohn; ein eigener Satz z. B. für Meister- oder Fremdstunden |
| Stoffe | z. B. 1,05 m je m, mit Verschnitt/Verlust in % | leer = Einkaufspreis des Produkts |
| Geräte | z. B. 0,3 Std Mauernutfräse je m | Pflicht |
| Sonstiges / Nachunternehmer | z. B. 1 Stk je Stk | Pflicht (mit Produkt: dessen Einkaufspreis) |

**Aus dem Produkt:** Bekommt ein Angebot eine Position mit Produkt, legt Kraken die Ansätze selbst an – den
Einkaufspreis als Stoffe (bei Dienstleistungen als Sonstiges) und den **Zeitansatz** des Produkts (Produkt › Preise &
Steuer, „Zeitansatz (Std je Einheit)“) als Lohn, sofern ein Mittellohn feststeht. Danach lassen sie sich anpassen.

Daraus rechnet Kraken je Position:

- **Zeitansatz** (Stunden je Einheit) und **Einzelkosten** je Einheit,
- **Lohn, Stoffe, Geräte, Sonstiges je Einheit einschließlich der Zuschläge** und
- den **kalkulierten Einheitspreis** = deren Summe (auch in der Positionsliste).

Am Angebot (Abschnitt Kalkulation): **Stunden**, **Einzelkosten**, **kalkulierte Summe**, **Deckungsbeitrag** (Auftragswert
netto minus Einzelkosten) in € und % sowie die **Positionen ohne Kalkulation** – die zählen im Auftragswert, aber ohne
Kosten. Wahlpositionen zählen wie in der Auftragssumme nicht mit.

Ändern sich die Sätze – anderes Schema am Angebot, Schema geändert, Kostensatz des Unternehmens geändert –, rechnen
**offene Angebote** (Angebot, versendet) sofort neu.

### Preise übernehmen

**Kalkulierte Preise übernehmen** (am Angebot) setzt den Einzelpreis aller kalkulierten Positionen auf den kalkulierten
Einheitspreis. Sie gelten danach als „von Hand“ gesetzt (die Preisliste rechnet sie nicht nach); Rabatte der Positionen
bleiben. Positionen ohne Kalkulation bleiben, wie sie sind. Die Meldung nennt den neuen Auftragswert und den
Deckungsbeitrag.

Der Einzelpreis bleibt frei – wer bewusst anders anbietet, sieht die Abweichung in den Preisblättern.

### Preisblätter

**Preisblätter (Kalkulation)** am Angebot öffnet ein PDF (quer):

1. **Preisermittlung bei Zuschlagskalkulation** (angelehnt an Formblatt 221): Mittellohn, Zuschläge auf Lohn und
   Kalkulationslohn; Zuschläge je Kostenart mit Einzelkosten und Anteil einschließlich Zuschlägen; Stunden,
   kalkulierte Summe und Angebotssumme.
2. **Aufgliederung der Einheitspreise** (angelehnt an Formblatt 223): je Position OZ, Kurztext, Menge, Einheit,
   Zeitansatz, Lohn, Stoffe, Geräte, Sonstiges (je Einheit einschließlich Zuschlägen), kalkulierter und angebotener
   Einheitspreis. Weicht der angebotene Preis ab, ist er rot markiert, mit Hinweis darunter – im Formblatt 223 müssen
   die Teilkosten den angebotenen Preis ergeben.

Die amtlichen Formblätter verlangt der Auftraggeber in seinen Vergabeunterlagen; Kraken liefert die Werte dafür.

### Urkalkulation

Mit der **Beauftragung** wird die Kalkulation festgeschrieben: Ansätze lassen sich nicht mehr ändern, das Schema nicht
mehr wechseln, und spätere Änderungen an Schema oder Kostensatz wirken nicht mehr. Die Preisblätter tragen dann den Stand
„Urkalkulation“. Darauf bauen nach VOB/B die Preise für geänderte und zusätzliche Leistungen auf (§ 2 Abs. 5 und 6) –
siehe [Nachträge](nachtraege.md). Positionen, die später in den Auftrag kommen (z. B. aus einem Nachtrag), haben keine
Kalkulation und zählen unter „Positionen ohne Kalkulation“.

### Rechte

| Rolle | Kalkulationsschemata | Ansätze und Kosten am Angebot |
| --- | --- | --- |
| Faktura | lesen, anlegen, ändern, löschen | ja |
| Vertrieb | lesen | ja |

Einzelkosten, Zuschläge, kalkulierte Preise, Deckungsbeitrag und Preisblätter sieht nur, wer das Recht
**„sale_order.costing“** hat (Administratoren sowieso). Alle anderen, die Angebote lesen dürfen (z. B. Tickets
bearbeiten, Dienstzugang), sehen diese Felder leer. Wer kalkuliert, sieht den Mittellohn – auch wenn er aus dem Kostensatz
des Unternehmens kommt. In SQL-Dashboards fehlen Kalkulationsschemata, Ansätze und die Kalkulationsfelder von Aufträgen
und Positionen für alle.

### Technik

Migration `0175_quote_costing.sql`: Tabellen `calc_schemes` und `calc_items`, Spalten `calc_*` an `sale_orders`,
`sale_order_lines` und `products`. Sätze je Auftrag in `sale_orders.calc_rates` (aus `calc_rates_of()`, nur offene
Angebote folgen Änderungen); Rechnen in `calc_item_logic`, `calc_line_refresh()` und `calc_order_refresh()`; Ansätze aus
dem Produkt in `sale_order_line_calc_defaults`. Modelle in `apps/api/src/models/quote-costing.ts`, Preisblätter in
`apps/api/src/sales/calculation.controller.ts` (`GET /api/sales/orders/:id/calculation`).
