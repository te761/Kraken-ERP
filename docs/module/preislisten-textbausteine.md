## Preislisten und Textbausteine

**Preislisten** halten Kundenpreise fest: Rahmenvertrag mit den Stadtwerken, Wohnungsbaugesellschaft mit 5 % auf alles,
Staffelpreise ab 10 Stück, ein eigener Preis für die Monteurstunde. Hängt eine Preisliste am Kunden, bekommt jede neue
Position in Angebot, Auftrag, Rechnung und Servicevertrag den richtigen Preis, ohne dass jemand nachschlägt.

**Textbausteine** sind die immer gleichen Texte: Einleitung und Schlusstext von Angebot und Rechnung sowie Langtexte für
Positionen („Oberfläche wiederherstellen“, „Entsorgung nach Nachweis“). Standardtexte stehen von selbst im Beleg,
Platzhalter wie `{kunde}` oder `{nummer}` füllt Kraken beim Drucken.

Beides steht unter **Faktura › Preislisten** und **Faktura › Textbausteine**. Anlegen und ändern dürfen die Rollen
**Faktura** und **Vertrieb**; **Stammdatenpflege** sieht die Preislisten. Wer keine Preislisten sehen darf, sieht
auch am Kunden nicht, welche gilt (der Name verrät oft den Rabatt), und in SQL-Panels fehlt die Spalte.

### Preisliste anlegen

| Feld | Bedeutung |
| --- | --- |
| Name | z. B. „Rahmenvertrag Stadtwerke 2027“ |
| Gültig ab / bis | leer = unbegrenzt. Maßgeblich ist das **Datum des Belegs** (Angebot bzw. Rechnung), nicht der heutige Tag. Außerhalb des Zeitraums gelten die normalen Verkaufspreise. |
| Rabatt auf dem Beleg ausweisen | An: Listenpreis und „abzüglich 8 % Rabatt“ stehen auf Angebot und Rechnung. Aus: nur der rabattierte Einzelpreis. |
| Unternehmen | leer = für alle Unternehmen |

Unter **Preise und Rabatte** stehen die Regeln, unter **Kunden** die Kunden, denen die Preisliste zugeordnet ist.
„Drucken“ ergibt die Preisliste als PDF, z. B. als Anlage zum Rahmenvertrag.

### Regeln

Jede Regel gilt für **ein Produkt**, **eine Produktkategorie** (mit allen Unterkategorien) oder **alle Produkte** und
legt den Preis auf eine von drei Arten fest:

| Preis | Ergebnis | Beispiel |
| --- | --- | --- |
| Festpreis | genau dieser Einzelpreis (netto); nur für ein Produkt | Verbindungsmuffe DN 100: 49,50 € |
| Rabatt auf den Verkaufspreis | Verkaufspreis des Produkts minus Prozent | Kategorie Elektromaterial: 8 % |
| Aufschlag auf den Einkaufspreis | Einkaufspreis plus Prozent, auf den Cent gerundet; nur für Produkte mit Einkaufspreis | alle Produkte: Einkauf + 18 % |

- **Ab Menge** macht Staffelpreise: „Sondermuffe 89,00 €“ und „Sondermuffe ab 10 Stk 82,00 €“. Es zählt die Menge
  der einzelnen Position. Die höchste erreichte Staffel gewinnt.
- **Gültig ab / bis** an der Regel: z. B. eine Preiserhöhung ab 1. Juli, ohne die alte Regel zu löschen. Zwei Regeln für
  dasselbe Ziel und dieselbe Menge dürfen sich zeitlich nicht überschneiden; Kraken meldet das beim Speichern.
- **Hinweis** steht im PDF der Preisliste unter der Regel.

**Welche Regel gewinnt?** Die genaueste: Produkt vor Kategorie, eine Unterkategorie vor ihrer Oberkategorie, Kategorie
vor „alle Produkte“. Bei gleicher Genauigkeit gewinnt die höchste erreichte Staffel. Trifft keine Regel zu, gilt der
Verkaufspreis des Produkts.

Am Produkt (Abschnitt Preise & Steuer) stehen unter **Kundenpreise** alle Regeln, die das Produkt direkt nennen.

### Preisliste am Kunden und am Beleg

- Am **Kunden** (Abschnitt Verkauf & Einkauf): Feld **Preisliste**.
- **Angebot/Auftrag** übernimmt beim Anlegen die Preisliste des Kunden (Abschnitt Abrechnung). Wechselt der Kunde, folgt
  die Preisliste, sofern bisher die des alten Kunden eingetragen war.
- **Rechnung** übernimmt die Preisliste aus dem Auftrag, sonst vom Kunden. Rechnungen aus dem Auftrag behalten die
  Preise des Auftrags.
- **Servicevertrag**: Positionen ohne eigenen Preis bekommen den Preis aus der Preisliste des Kunden, ein Rabatt ist dort
  schon eingerechnet.

Eine archivierte Preisliste oder eine Preisliste eines anderen Unternehmens lässt sich nicht zuordnen.

### Preise in den Positionen

Bei einer **neuen Position**, einem **anderen Produkt** und einer **geänderten Menge** (Staffel!) sucht Kraken den Preis
aus der Preisliste des Belegs. Unter **Preis aus Preisliste** steht an der Position, welche Regel gegriffen hat.

**Von Hand gesetzte Preise bleiben.** Wer Einzelpreis oder Rabatt einer Position selbst ändert, setzt damit „Preis von
Hand“: Kraken rechnet diese Position nicht mehr nach. Neues Produkt = wieder Preis aus der Preisliste.

**Preise aus Preisliste** (Knopf an Angebot und Rechnungsentwurf) rechnet alle Positionen neu, z. B. nach einer
Änderung der Preisliste. Mit „Auch von Hand gesetzte Preise und Rabatte ersetzen“ auch die von Hand gesetzten.
Wird die Preisliste eines Angebots oder Rechnungsentwurfs gewechselt, passiert das von selbst.

Nicht nachgerechnet werden:

- beauftragte Aufträge (die Preise sind vereinbart),
- gebuchte Rechnungen,
- Rechnungspositionen aus Auftrag, Aufmaß, Abschlag oder Weiterberechnung einer Lieferantenrechnung: sie behalten den
  Preis ihrer Quelle.

### Textbausteine

| Feld | Bedeutung |
| --- | --- |
| Verwendung | Einleitung, Schlusstext oder Positionstext (Langtext) |
| Belegart | alle, Angebot, Auftragsbestätigung, Rechnung (alle Arten), Abschlagsrechnung, Schlussrechnung |
| Standardtext | nur Einleitung und Schlusstext: steht von selbst im Beleg, wenn dort nichts eingetragen ist |
| Geschäftsbereich | leer = für alle; sonst Vorrang bei Belegen dieses Geschäftsbereichs |
| Unternehmen | leer = für alle Unternehmen |

**Einfügen:** Unter Einleitung und Schlusstext von Auftrag und Rechnung und unter dem Langtext einer Position steht
**Textbaustein einfügen**. Die Liste zeigt die passenden Bausteine (Angebot: Angebot und „alle“), die Suche filtert,
Enter nimmt den ersten Treffer. Der Text kommt an die Stelle der Schreibmarke, sonst ans Ende.

**Standardtexte:** Je Verwendung, Belegart, Geschäftsbereich und Unternehmen gibt es einen; ein neuer Standardtext löst
den bisherigen ab. Gesucht wird vom Genauesten zum Allgemeinsten: zuerst ein Standardtext des Geschäftsbereichs, dann
die genaueste Belegart (Abschlagsrechnung vor Rechnung vor „alle“), dann der des eigenen Unternehmens vor dem für alle.

- **Angebot/Auftrag:** Ist die Einleitung leer, druckt Kraken den Standardtext für Angebot bzw., nach dem
  Beauftragen, für die Auftragsbestätigung. Ein leerer Schlusstext entsprechend.
- **Rechnung:** Der Standardtext wird beim Anlegen eingetragen und lässt sich danach ändern. Gutschriften bekommen
  keinen.

Mitgeliefert werden die bisherigen festen Texte als Standardtexte („Gerne bieten wir Ihnen an“, „wir danken für Ihren
Auftrag“ usw.) und einige Beispiele.

### Platzhalter

Platzhalter in geschweiften Klammern bleiben im Beleg stehen und werden **beim Drucken** gefüllt (PDF und XRechnung).
So stimmt `{nummer}` auch dann, wenn die Rechnung erst später gebucht wird; im Entwurf steht dort „Entwurf“.

| Platzhalter | Inhalt |
| --- | --- |
| `{kunde}` | Name des Kunden |
| `{projekt}` | Projekt |
| `{bezeichnung}` | Bezeichnung des Auftrags; ohne Auftrag (bzw. ohne Bezeichnung) der Name des Projekts |
| `{nummer}` | Angebots-, Auftrags- bzw. Rechnungsnummer |
| `{datum}` | Datum des Belegs |
| `{gueltig_bis}` | Angebot gültig bis |
| `{zahlungsziel}` | Zahlungsziel in Tagen |
| `{faellig_am}` | Rechnung fällig am |
| `{bestellnummer}` | Bestellnummer des Kunden |
| `{leistungszeitraum}` | Leistungszeitraum der Rechnung |
| `{firma}` | eigenes Unternehmen |

Ein unbekannter Platzhalter (z. B. Tippfehler `{kunden}`) lässt sich im Textbaustein nicht speichern. Fehlt ein Wert
(Auftrag ohne Projekt), bleibt die Stelle leer. `{bezeichnung}` nimmt ohne Auftrag den Namen des Projekts; für Rechnungen
ohne Auftrag und Projekt den Text besser ohne `{bezeichnung}` schreiben. Positionstexte haben keine Platzhalter: sie sollen in jedem Beleg
gleich lauten.

Beispiel Einleitung: `gemäß Rahmenvertrag bieten wir Ihnen für {bezeichnung} an (gültig bis {gueltig_bis}):` ergibt
im PDF „gemäß Rahmenvertrag bieten wir Ihnen für Netzanschlüsse Nordviertel an (gültig bis 31.01.2027):“.
