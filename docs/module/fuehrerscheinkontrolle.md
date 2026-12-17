## Führerscheinkontrolle

Wer Mitarbeiter Firmenfahrzeuge fahren lässt, muss sich davon überzeugen, dass sie eine gültige Fahrerlaubnis haben –
sonst haftet der Halter mit (§ 21 Abs. 1 Nr. 2 StVG: „Fahren lassen ohne Fahrerlaubnis“). Üblich und von Versicherern
erwartet ist die **Vorlage des Originals mindestens halbjährlich**. Kraken führt dazu je Mitarbeiter den Führerschein,
erfasst die Kontrollen, rechnet die nächste aus, sperrt Fahrer ohne gültige Kontrolle für Fahrzeuge und erinnert
rechtzeitig.

Gehört zum Modul **Fuhrpark** (Einstellungen › Module).

> Kraken ersetzt keine Rechtsberatung. Welche Frist gilt und wie kontrolliert wird, legt das Unternehmen fest
> (z. B. mit dem Versicherer). Eine Kopie oder ein Foto des Führerscheins ist kein Nachweis der Kontrolle.

### Führerschein erfassen

Fuhrpark › **Führerscheine** › Anlegen. Je Mitarbeiter gibt es einen gültigen Eintrag; ein neues Dokument trägt man im
vorhandenen Eintrag ein (alte, archivierte Einträge bleiben erhalten).

| Feld | Bedeutung |
| --- | --- |
| Mitarbeiter | Pflicht; fest – das Unternehmen kommt vom Mitarbeiter |
| Führerscheinnummer | Feld 5, wird groß geschrieben |
| Ausgestellt am, Behörde | Felder 4a und 4c |
| Dokument gültig bis | Feld 4b. Kartenführerscheine seit 2013 gelten 15 Jahre; abgelaufen = gesperrt |
| Klassen | wie auf dem Führerschein (AM bis T) |
| Klassen C/D gültig bis | Spalte 11. Die Klassen C1, C1E, C, CE, D1, D1E, D und DE sind auf 5 Jahre befristet – das Datum ist Pflicht, sobald eine davon eingetragen ist |
| Schlüsselzahl 95 bis | Berufskraftfahrerqualifikation; nur Erinnerung, keine Sperre (Fahrten im Handwerk fallen oft unter die Ausnahme in § 2 BKrFQG) |
| Auflagen und Schlüsselzahlen | Feld 12, z. B. 01 (Sehhilfe), 96 (Anhänger bis 4,25 t mit B) |
| Eigene Kontrollfrist | leer = Frist des Unternehmens |

**Eingeschlossene Klassen** rechnet Kraken selbst nach § 6 Abs. 3 FeV: A schließt A2, A1 und AM ein, B schließt AM und L
ein, C schließt C1 ein, CE schließt C1E, BE und T ein, DE schließt D1E und BE ein; mit Bedingung z. B. CE mit D1 auch D1E.

### Kontrolle erfassen

Am Führerschein **Kontrolle erfassen** (auch für mehrere markierte Führerscheine auf einmal, z. B. nach einer
Unterweisung): Datum, Art (Vorlage des Originals oder elektronische Kontrolle über Prüfsiegel, Lesegerät, App), Ergebnis.
Kontrolliert hat, wer die Aktion ausführt. Bei „nicht in Ordnung“ ist eine Bemerkung Pflicht (nicht vorgelegt, Klasse
fehlt, Fahrverbot …). Ein Kontrolldatum in der Zukunft wird abgelehnt.

Die Kontrollen stehen auch unter Fuhrpark › **Führerscheinkontrollen** (Nummern FK-00001 …). Es zählt die neueste.

### Frist, Stand und Sperre

- **Frist:** Einstellungen › Unternehmen › „Führerscheinkontrolle alle … Monate“ (Standard 6), am Führerschein änderbar.
  Ändert sich die Frist des Unternehmens, rechnet Kraken die nächste Kontrolle aller Führerscheine ohne eigene Frist neu.
- **Nächste Kontrolle** = letzte Kontrolle in Ordnung + Frist.

| Stand | wann | gesperrt |
| --- | --- | --- |
| In Ordnung | nächste Kontrolle liegt weiter als 14 Tage in der Zukunft | nein |
| Kontrolle bald fällig | in den nächsten 14 Tagen | nein |
| Kontrolle überfällig | Termin überschritten | **ja** |
| Nicht in Ordnung | letzte Kontrolle nicht in Ordnung | **ja** |
| Abgelaufen | Dokument abgelaufen | **ja** |
| Noch nicht kontrolliert | Führerschein erfasst, aber noch keine Kontrolle | **ja** |

Den Stand rechnet die Datenbank bei jeder Änderung und jeden Morgen neu.

### Fahrer eines Fahrzeugs

- Am Fahrzeug gibt es das Feld **Nötige Führerscheinklasse** (z. B. C1 für einen 7,5-Tonner, BE mit schwerem Anhänger).
- Ein **neuer Fahrer** (oder eine neue Klasse am Fahrzeug) wird abgelehnt, wenn
  - sein erfasster Führerschein gesperrt ist („Fritz Fahrer darf nicht fahren: Führerscheinkontrolle überfällig seit …“),
  - das Fahrzeug eine Klasse braucht und er keinen erfassten Führerschein hat oder ihm die Klasse fehlt
    (eingeschlossene Klassen zählen mit),
  - die nötige Klasse C/D abgelaufen ist.
- Ohne erfassten Führerschein und ohne nötige Klasse am Fahrzeug prüft Kraken nichts – so lässt sich die Funktion
  schrittweise einführen. Die wöchentliche Übersicht nennt Fahrer ohne erfassten Führerschein.
- Ein schon zugeordneter Fahrer bleibt zugeordnet, wenn seine Kontrolle später überfällig wird; die Übersicht nennt
  „Fahrzeuge mit gesperrtem Fahrer“.

### Erinnerungen

Täglich ab 6 Uhr (Benachrichtigung in der App, je nach Einstellung auch per E-Mail):

- **An den Fahrer** (mit Benutzerkonto): „Führerscheinkontrolle fällig“ 14 Tage vorher und „überfällig“ am Tag danach,
  je einmal. 90 Tage vor Ablauf des Dokuments, der Klassen C/D oder der Schlüsselzahl 95: „Verlängerung rechtzeitig
  beantragen“ (je Datum einmal).
- **An die Fuhrparkverantwortlichen** (Recht „Führerscheinkontrollen: Anlegen“, sonst „Führerscheine: Bearbeiten“):
  Übersicht je Unternehmen, wöchentlich oder sobald mehr Kontrollen überfällig sind – überfällig, bald fällig, Fahrzeuge
  mit gesperrtem Fahrer, noch nie kontrolliert, abgelaufen, laufen in 90 Tagen ab, Fahrer ohne erfassten Führerschein.
  Nur für Unternehmen, in denen Führerscheine erfasst sind.

### Nachweis (PDF)

Drucken am Führerschein: Führerscheindaten, alle Kontrollen mit Art und Prüfer, Stand und nächste Kontrolle, dazu die
**Erklärung des Fahrers** („Wird mir die Fahrerlaubnis entzogen … teile ich das sofort mit“) mit Unterschriftszeilen.

### Rechte und Datenschutz

| Rolle | darf |
| --- | --- |
| Disposition | Führerscheine und Kontrollen anlegen und bearbeiten |
| Personal | lesen |
| Monteur | den **eigenen** Führerschein und die eigenen Kontrollen sehen (wann muss ich ihn zeigen?) |

- Wer Führerscheine weder bearbeiten noch kontrollieren darf, sieht nur den eigenen.
- SQL-Panels sehen Führerscheinnummer, Auflagen (z. B. Sehhilfe) und Notizen nicht.
- **Anonymisieren** eines ausgeschiedenen Mitarbeiters (Einstellungen › Datenschutz) löscht Führerschein und Kontrollen
  samt Notizen, Dateien und Ereignisdaten. Die Datenauskunft enthält beides.

### Fahrerunterweisung

Die jährliche Unterweisung der Fahrer (DGUV Vorschrift 1 § 4, DGUV Vorschrift 70 § 35) gehört in die **Schulungen**: Funktion „Fahrer/in“ an den
Mitarbeitern, Schulungspflicht „Fahrerunterweisung“ alle 12 Monate (siehe [Schulungen](schulungen.md)). Nach der
Unterweisung lassen sich die Führerscheine aller Teilnehmer in der Liste markieren und mit **Kontrolle erfassen** in
einem Schritt kontrollieren.
