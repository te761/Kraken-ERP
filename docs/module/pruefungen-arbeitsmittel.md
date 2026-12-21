## Prüfungen der Arbeitsmittel (DGUV V3 und BetrSichV)

Kraken führt ein **Verzeichnis der Arbeitsmittel**, die regelmäßig geprüft werden müssen: Bohrhammer, Flex,
Kabeltrommeln, Baustromverteiler mit RCD, Leitern, Anschlagmittel, PSA gegen Absturz, Feuerlöscher. Für jedes
Arbeitsmittel rechnet die Datenbank die nächste Prüfung aus, bewertet Messwerte gegen die Grenzwerte, sperrt
überfällige und defekte Geräte und erinnert rechtzeitig. Prüfprotokolle und Prüfnachweise gibt es als PDF
(Aufzeichnungen nach BetrSichV § 14 Abs. 7).

Gehört zum Modul **Arbeitssicherheit** (Einstellungen › Module).

> Die Fristen sind **Richtwerte**. Welche Frist gilt, legt das Unternehmen in der Gefährdungsbeurteilung fest
> (BetrSichV § 3 Abs. 6, DGUV Vorschrift 3 § 5). Die Fristen der Gerätearten lassen sich ändern.

### Gerätearten und Prüffristen

Arbeitssicherheit › **Gerätearten und Prüffristen**. Mitgeliefert werden:

| Geräteart | Prüfverfahren | Frist | auf Baustellen |
| --- | --- | --- | --- |
| Ortsveränderliches elektrisches Gerät | elektrisch (DIN EN 50699 / VDE 0702) | 6 Monate | 3 Monate |
| Verlängerungs- und Geräteanschlussleitung, Kabeltrommel, Mehrfachsteckdose | elektrisch | 6 Monate | 3 Monate |
| Fehlerstrom-Schutzeinrichtung (RCD) in nichtstationärer Anlage, z. B. Baustromverteiler | RCD | 1 Monat | – |
| Leiter, Tritt | Sicht- und Funktionsprüfung | 12 Monate | – |
| Anschlagmittel (Hebebänder, Rundschlingen, Ketten, Seile) | Sicht- und Funktionsprüfung | 12 Monate | – |
| Persönliche Schutzausrüstung gegen Absturz | Sicht- und Funktionsprüfung | 12 Monate | – |
| Feuerlöscher | Sicht- und Funktionsprüfung | 24 Monate | – |

Je Geräteart stehen außerdem die **Grundlage**, **wer prüft** (Elektrofachkraft, befähigte Person, Sachkundiger) und
die **Kontrolle durch den Benutzer** (z. B. „Vor jeder Benutzung auf sichtbare Schäden prüfen“, beim RCD „Arbeitstäglich
Prüftaste betätigen“). Beides steht auf dem Prüfnachweis.

**Fehlerquote:** Die Datenbank zählt jeden Tag die Wiederholungsprüfungen der letzten 12 Monate und wie viele davon
nicht bestanden sind. Liegt die Quote dauerhaft unter 2 %, kann die Frist nach DGUV V3 verlängert werden – das ist eine
Entscheidung der Gefährdungsbeurteilung, Kraken zeigt nur die Zahl.

Ändert sich die Frist einer Geräteart, rechnet Kraken die nächste Prüfung aller Arbeitsmittel ohne eigene Frist neu.

### Arbeitsmittel anlegen

Arbeitssicherheit › **Arbeitsmittel**.

| Feld | Bedeutung |
| --- | --- |
| Inventarnummer | leer = nächste Nummer (BM-00001 …); je Unternehmen eindeutig. Auch eine vorhandene Nummer vom Aufkleber geht. |
| Bezeichnung, Geräteart | Pflicht |
| Hersteller, Typ, Seriennummer | für Protokoll und Etikett |
| Schutzklasse | I (Schutzleiter), II (schutzisoliert), III (Schutzkleinspannung); bestimmt die Messungen und Grenzwerte |
| Länge der Anschlussleitung | nur Schutzklasse I: daraus der Grenzwert des Schutzleiterwiderstands |
| Mit Heizelementen, Leistung | z. B. Bautrockner, Heizlüfter: andere Grenzwerte für Isolationswiderstand und Schutzleiterstrom |
| Einsatzbereich | Baustelle (kürzere Frist), Werkstatt, Büro |
| Eigene Prüffrist | leer = Frist der Geräteart |
| In Betrieb seit | ohne erfasste Prüfung: erste Fälligkeit = In Betrieb seit + Frist |
| Fällig laut bisherigem Nachweis | nur ohne erfasste Prüfung: Fälligkeit aus der bisherigen Prüfliste übernehmen |
| Bei Mitarbeiter / Im Fahrzeug / Auf Baustelle / Projekt / Lagerort | wo das Arbeitsmittel gerade ist |

Am Mitarbeiter („Arbeitsmittel“) und am Fahrzeug („Arbeitsmittel an Bord“) stehen die Geräte, die dort sind.

### Zustand und Sperre

Den Zustand rechnet die Datenbank bei jeder Änderung und jeden Morgen neu:

| Zustand | wann | gesperrt |
| --- | --- | --- |
| In Ordnung | nächste Prüfung liegt weiter in der Zukunft | nein |
| Bald fällig | Prüfung in den nächsten 30 Tagen (bei Fristen bis 3 Monate: 7 Tage) | nein |
| Überfällig | Prüftermin überschritten | **ja** |
| Nicht bestanden | letzte Prüfung nicht bestanden | **ja** |
| Defekt gemeldet | jemand hat einen Defekt gemeldet | **ja** |
| Ohne Prüftermin | weder Prüfung noch Inbetriebnahme bekannt | nein |
| Ausgesondert | außer Betrieb genommen | – |

Ein **gesperrtes** Arbeitsmittel kann keinem Mitarbeiter, keinem Fahrzeug und keinem Projekt neu zugeordnet werden
(„… ist gesperrt und darf nicht ausgegeben werden – erst prüfen lassen“). Wer es gerade hat, wird benachrichtigt.

**Aktionen am Arbeitsmittel:**

- **Prüfung erfassen** – öffnet die Prüfliste (siehe unten).
- **Defekt melden** – darf jeder, der das Gerät sehen kann, auch der Monteur in der App. Mit kurzer Beschreibung.
  Das Gerät ist sofort gesperrt, die Prüfverantwortlichen bekommen eine Nachricht. Eine bestandene Prüfung nach der
  Meldung hebt die Sperre auf; „Defektmeldung aufheben“ geht auch ohne Prüfung (z. B. Fehlalarm).
- **Aussondern** – mit Grund; das Gerät ist danach niemandem mehr zugeordnet und fällt aus Listen und Erinnerungen.
- **Etikett drucken** – QR-Code mit Inventarnummer, Bezeichnung und Typ; Bogen mit 3 × 8 Etiketten (70 × 37 mm),
  bereits benutzte Felder lassen sich überspringen. Für viele Geräte auf einmal: in der Prüfliste ankreuzen und
  „Etiketten drucken“.
- **PDF: Prüfnachweis** – Gerätekarte mit Stammdaten, Grundlage, Kontrolle durch den Benutzer und allen Prüfungen.

### Prüfungen erfassen (Prüfliste)

Arbeitssicherheit › **Prüfungen** ist für die Prüfperson gemacht, die viele Geräte nacheinander prüft:

1. Oben die Kacheln (überfällig, bald fällig, gesperrt …) filtern die Liste.
2. Gerät öffnen: Inventarnummer eintippen, Etikett mit dem Handscanner lesen oder **Kamera** (QR-Code).
3. Das Formular zeigt nur die Messungen, die für die Schutzklasse gelten, mit den Grenzwerten des Geräts.
   Liegt ein Wert außerhalb, wird er sofort rot.
4. **Bestanden – speichern** oder **Nicht bestanden – speichern**. Danach: Prüfprotokoll als PDF, „Weitere Prüfung“
   oder **Nächstes Gerät**.

Prüfer und Prüfgerät werden vorbelegt (angemeldeter Benutzer, zuletzt benutztes Prüfgerät). Eine externe Prüffirma
kann als Kontakt eingetragen werden.

**Grenzwerte** der Wiederholungsprüfung nach DIN EN 50699 (VDE 0702), die Kraken prüft:

| Messung | Grenzwert |
| --- | --- |
| Schutzleiterwiderstand (Schutzklasse I) | höchstens 0,3 Ω bis 5 m Leitung, je weitere angefangene 7,5 m + 0,1 Ω, höchstens 1 Ω |
| Isolationswiderstand | Schutzklasse I mindestens 1 MΩ (mit Heizelement 0,3 MΩ), Schutzklasse II mindestens 2 MΩ |
| Schutzleiterstrom (Schutzklasse I) | höchstens 3,5 mA; mit Heizelement über 3,5 kW 1 mA je kW, höchstens 10 mA |
| Berührungsstrom | höchstens 0,5 mA |

Bei RCDs werden Auslösezeit und Auslösestrom erfasst (ohne Grenzwert in Kraken – der hängt vom Typ ab).

**Regeln beim Speichern** (prüft die Datenbank, gilt auch für Import, API und Automatisierungen):

- Prüfdatum nicht in der Zukunft; Prüfer ist Pflicht.
- **Nicht bestanden** braucht die festgestellten Mängel. Das Gerät ist gesperrt, bis eine bestandene Prüfung folgt.
- **Bestanden** geht nicht, wenn Sicht- oder Funktionsprüfung Mängel hat.
- **Bestanden mit Messwert außerhalb des Grenzwerts** geht nur mit Begründung unter „Bemerkungen“ (z. B. abweichende
  Herstellerangabe). Kraken schreibt die Abweichung ins Protokoll.
- Die **nächste Prüfung** ist Prüfdatum + Frist. Sie lässt sich ändern, muss aber nach dem Prüfdatum liegen; bei
  „Nicht bestanden“ bleibt sie leer.
- Das Arbeitsmittel einer Prüfung lässt sich nicht nachträglich ändern. Eine falsche Prüfung wird archiviert; dann
  gilt wieder die vorige.

**Prüfprotokoll (PDF)** je Prüfung: Gerät, Grundlage, Prüfer, Prüfgerät, jeder Prüfschritt mit Messwert, Grenzwert
und Bewertung, Ergebnis, nächste Prüfung und Unterschriftszeile.

### Erinnerungen

Jeden Morgen (zusammen mit den anderen Erinnerungen):

- **Wer das Gerät hat** (Mitarbeiter, bzw. Fahrer des Fahrzeugs, in dem es liegt) bekommt einmal „Prüfung fällig: …“,
  wenn die Prüfung bald fällig ist, und einmal „Gesperrt: …“, wenn sie überfällig ist.
- **Prüfverantwortliche** (wer Prüfungen erfassen darf; gibt es niemanden, wer Arbeitsmittel bearbeiten darf) bekommen wöchentlich eine
  Übersicht „Prüfungen der Arbeitsmittel: X überfällig, Y bald fällig“ mit Link auf die Prüfliste – früher, sobald
  mehr Geräte überfällig werden.

Die Prüftermine stehen außerdem im **Kalender** der Arbeitsmittel und lassen sich als
[Kalender-Abo](kalender-abo.md) einbinden („Prüftermine meiner Arbeitsmittel“).

### Rechte und Rollen

| Rolle | Arbeitsmittel | Prüfungen |
| --- | --- | --- |
| **Prüfer Arbeitsmittel** (neu) | alle sehen und bearbeiten | erfassen und ändern |
| Arbeitsschutz | alles | alles |
| Lager | alle sehen, anlegen, bearbeiten | sehen |
| Disposition, Nur Lesen | alle sehen | sehen |
| Monteur | nur die eigenen und die im eigenen Fahrzeug; Defekt melden | sehen |

Das Recht **„Arbeitsmittel: alle sehen“** entscheidet, ob jemand alle Geräte sieht oder nur die eigenen.

### Quellen

- [BetrSichV § 14 – Prüfung von Arbeitsmitteln](https://www.gesetze-im-internet.de/betrsichv_2015/__14.html)
- [BG BAU: Elektrosicherheit am Bau, Teil 2](https://www.bgbau.de/fileadmin/Medien-Objekte/Medien/Zeitschrift/Beileger_Kompetenzzentrum_Elektrosicherheit_am_Bau_Teil_2.pdf)
- [KomNet-Dialog 26279 (Prüffristen elektrischer Arbeitsmittel)](https://www.komnet.nrw.de/_sitetools/dialog/26279)
- [DGUV Fachbereich PSA: PSA gegen Absturz, FAQ](https://dguv.de/fb-psa/sachgebiete/sachgebiet-psa-gegen-absturz/faq-zum-sachgebiet/index.jsp)
- [ASR A2.2 Nr. 7 – Prüfung von Feuerlöschern](https://vorschriften.bgn-branchenwissen.de/daten/tr/asr_a2_2/7.htm)
