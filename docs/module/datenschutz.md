## Datenschutz: Auskunft, Anonymisieren und Löschfristen

Unter **Einstellungen › Datenschutz** beantworten Sie Anfragen nach der DSGVO und löschen Personen, wenn die
Aufbewahrungsfristen abgelaufen sind:

- **Auskunft** (Art. 15 DSGVO): alle gespeicherten Daten einer Person als ZIP-Datei.
- **Anonymisieren** (Art. 17 DSGVO): die Person verschwindet. Rechnungen, Buchungen und Belege bleiben, solange das
  Gesetz es verlangt.
- **Löschvorschläge:** wer nach Ablauf der Fristen anonymisiert werden kann. Kraken meldet das einmal im Monat.
- **Protokoll:** jede Auskunft und jedes Anonymisieren, ohne Namen.

Personen sind Kontakte, Mitarbeiter sowie Leads und Tickets ohne Kontakt (z. B. eine Anfrage nur mit E-Mail-Adresse).
Am Kontakt, Mitarbeiter, Lead oder Ticket führt der Knopf **Datenschutz** direkt zur Person.

### Recht

**„Datenschutz: Datenauskünfte erstellen, Personen anonymisieren …“** (`privacy.manage`), standardmäßig nur
Administratoren. Wer das Recht hat, sieht in der Auskunft **alle** Daten der Person, auch Privatdaten von Mitarbeitern
und Modelle ohne eigenes Leserecht. Das gilt nur in den eigenen Unternehmen. Eine Rolle „Datenschutz“ nur mit diesem Recht
eignet sich für den Datenschutzbeauftragten.

### Einstellungen am Unternehmen

Einstellungen › Unternehmen, Abschnitt **Datenschutz**:

| Feld | Bedeutung |
| --- | --- |
| Ansprechpartner Datenschutz | Name und Kontakt des Datenschutzbeauftragten bzw. der zuständigen Stelle; steht in jeder Auskunft |
| Hinweise in der Datenauskunft | z. B. Zwecke, Empfänger, Herkunft der Daten und Rechte der Person (Art. 15 Abs. 1 DSGVO); steht am Anfang jeder Auskunft |
| Aufbewahrung Buchungsbelege | Vorgabe **8 Jahre**: Rechnungen, Eingangsrechnungen, Zahlungen, Kontoumsätze, Spesen |
| Aufbewahrung Handels- und Geschäftsbriefe | Vorgabe **6 Jahre**: Angebote, Aufträge, Bestellungen, Verträge, Bürgschaften |
| Aufbewahrung Personalunterlagen | Vorgabe **6 Jahre** nach dem Austritt |
| Aufbewahrung Anfragen ohne Auftrag | Vorgabe **3 Jahre**: Leads, Tickets und Kontakte ohne Geschäft, ab dem Abschluss bzw. der letzten Änderung |

Erlaubt sind 1 bis 30 Jahre. Jede Frist beginnt mit dem Ende des Kalenderjahres, in dem der Beleg entstanden ist (§ 147
Abs. 4 AO). Die Vorgaben bitte mit dem Steuerbüro abstimmen. Zum Beispiel läuft die Frist für Buchungsbelege nach § 147
Abs. 3 AO länger, solange die Festsetzungsfrist für die Steuer noch offen ist (etwa nach einer Außenprüfung).

**Gesetzliche Grundlagen der Vorgaben:**
- **Buchungsbelege:** 8 Jahre seit dem 1.1.2025 (Viertes Bürokratieentlastungsgesetz; § 147 Abs. 3 AO, § 257 Abs. 4 HGB).
- **Handels- und Geschäftsbriefe:** 6 Jahre.
- **Bücher und Jahresabschlüsse:** 10 Jahre. Die liegen beim Steuerbüro (DATEV), nicht in Kraken.
- **Lohnkonto:** bis zum Ende des 6. Kalenderjahres nach der letzten Eintragung (§ 41 EStG). Die Lohnabrechnung selbst liegt in DATEV LODAS.
- **Arbeitszeitnachweise:** 2 Jahre (§ 16 Abs. 2 ArbZG).
- **Verbandbuch:** 5 Jahre (§ 24 Abs. 6 DGUV Vorschrift 1).
- **Vorsorgekartei** der arbeitsmedizinischen Vorsorge: bis zum Ende der Beschäftigung, dann zu löschen (§ 3 Abs. 4 ArbMedVV).
- **Anfragen ohne Auftrag:** keine Aufbewahrungspflicht; 3 Jahre entsprechen der regelmäßigen Verjährung (§ 195 BGB).

### Person suchen

Nach Name, Kontaktnummer, Personalnummer, Lead- bzw. Ticketnummer oder E-Mail-Adresse. Leads und Tickets eines Kontakts
gehören zu dessen Auskunft. Einzeln erscheinen nur Leads und Tickets ohne Kontakt.

Die Übersicht der Person zeigt:

- **Aufbewahrung:** bis wann Belege mit ihren Daten aufbewahrt werden müssen, und welcher Beleg die Frist bestimmt (der
  späteste). Bei Mitarbeitern zählen der Austritt sowie eingereichte Spesen, Reisekostenvorschüsse und Überstundenauszahlungen.
- **Offene Vorgänge:** was ein Anonymisieren noch verhindert:
  - **Kontakte:** offene Rechnungen, Entwürfe, offene Aufträge, Bestellungen, Projekte, laufende Serviceverträge,
    Bürgschaften, Anmeldungen der Bauabzugsteuer, ein noch einbehaltener Sicherheitseinbehalt, offene Leads und Tickets.
  - **Mitarbeiter:** noch beschäftigt, d. h. ohne Austrittsdatum oder mit einem Austrittsdatum in der Zukunft.
- **Daten zur Person:** in welchen Listen es Einträge zu ihr gibt.

### Auskunft

**Auskunft herunterladen** erzeugt eine ZIP-Datei:

| Datei | Inhalt |
| --- | --- |
| `Datenauskunft.html` | zum Lesen und Ausdrucken: Verantwortlicher, Ansprechpartner Datenschutz, Ihre Hinweise, Speicherdauer, Stammdaten, je Liste eine Tabelle, Verlauf und Notizen, Dateiliste |
| `Datenauskunft.json` | dieselben Daten maschinenlesbar (Art. 20 DSGVO) |
| `Dateien/…` | die Dateien der Person und der Einträge, z. B. Rechnungs-PDFs, Belege, Fotos |

**Was zur Person gehört:** alles, was in Kraken auf sie verweist.

- **Kontakte:** Rechnungen, Aufträge, Projekte, Kontoumsätze, Lastschriften, Bankverbindungen, Geräte, Serviceverträge,
  Tickets usw. Dazu kommen Leads, Tickets und eingegangene E-Mails ohne Kontakt mit derselben E-Mail-Adresse.
- **Mitarbeiter:**
  - Anwesenheiten, Abwesenheiten, Einsätze, Spesen, Schulungen, Vorsorge, Tankungen usw.;
  - das Benutzerkonto ohne Passwort;
  - eigene Tickets und Lesebestätigungen.
- **Nicht dabei:** was die Person als Sachbearbeiter getan hat, z. B. „Freigegeben von“, und bei Lieferanten die
  Lieferantenpreise und Rabattgruppen.

Je Liste stehen höchstens 1.000 Einträge in der Auskunft, Dateien zusammen bis 64 MB. Was fehlt, ist vermerkt und kann
gesondert nachgereicht werden. Die Datei wird nicht gespeichert. Bitte sicher übermitteln, z. B. verschlüsselt oder per
Post auf einem Datenträger. Die Auskunft ist innerhalb eines Monats fällig (Art. 12 Abs. 3 DSGVO).

### Anonymisieren

**Was gelöscht wird:**

| Person | Daten |
| --- | --- |
| Kontakt | Name (wird „Anonymisiert K000123“), Anschrift, E-Mail, Telefon, Website, USt-IdNr., Steuernummer, Notizen, eigene Felder, Mandat, **Bankverbindungen**, Dateien und Notizen am Kontakt; Baustellenanschriften der Projekte, Serviceverträge und Geräte; Leads und Tickets des Kontakts und ohne Kontakt mit seiner E-Mail-Adresse; ausgehende E-Mails an die Person; eingegangene E-Mails von ihr (außer Eingangsrechnungen) |
| Mitarbeiter | Name (wird „Anonymisiert 00012“), Kontakt- und Privatdaten, Geburtsdatum, Ausweisnummer, Notizen, eigene Felder, **Vorsorgekartei**; Verweise als Vorgesetzte, Vertretung, Abteilungsleitung und Fahrer; das **Benutzerkonto** (gesperrt, Anmeldename „anonym-…“, alle Sitzungen beendet, API-Schlüssel gelöscht) |
| Lead / Ticket | Kontaktdaten, Beschreibung, Notizen, Dateien |

In allen Fällen bleiben im Verlauf des Datensatzes nur Zeit, Benutzer und Art der Änderung stehen, die Werte werden
gelöscht. Ebenso die gespeicherten Ereignisse (für Automatisierungen und Anbindungen) und Benachrichtigungen zum Datensatz.

**Was bleibt:**
- Rechnungen, Gutschriften, Eingangsrechnungen, Zahlungen, Kontoumsätze, Aufträge, Bestellungen und ihre Dateien bleiben
  unverändert.
- Gebuchte Rechnungen haben ihr PDF und ihre XRechnung seit dem Buchen, mit Anschrift.
- **Aufträge, Bestellungen und Anmeldungen der Bauabzugsteuer** werden vor dem Anonymisieren als PDF archiviert („Archiv_…pdf“
  am Beleg, mit Anschrift, unveränderbar). So bleibt jeder Beleg so wiedergabefähig, wie er verschickt wurde (§ 257 HGB, § 147 AO).
- Anwesenheiten, Abwesenheiten und Spesen eines Mitarbeiters bleiben am anonymisierten Mitarbeiter, ohne Namen.

**Bedingungen:**
- **Nichts offen.** Erst Rechnungen bezahlen bzw. stornieren, Aufträge abschließen, Leads und Tickets schließen; bei
  Mitarbeitern das Austrittsdatum eintragen.
- **Aufbewahrungsfrist:** Läuft sie noch, geht es nur mit „Trotz Aufbewahrungsfrist anonymisieren“. Die Belege selbst
  bleiben dann bis zum Fristende unverändert (Art. 17 Abs. 3 lit. b DSGVO). Das ist der übliche Weg bei einem Löschantrag.
- **Grund:** steht im Protokoll, z. B. „Löschantrag vom 01.12.“ oder „Frist abgelaufen“.
- **Nicht das eigene Konto:** Das eigene Benutzerkonto lässt sich nicht anonymisieren.

**Danach:**
- Der Datensatz ist archiviert und lässt sich nicht wieder aktivieren. Personenbezogene Angaben lassen sich nicht mehr
  eintragen.
- Ein anonymisierter Kontakt lässt sich nicht für neue Aufträge, Bestellungen, Leads, Tickets, Projekte oder
  Serviceverträge wählen. Rechnungen gehen weiter, z. B. eine Gutschrift zu einer alten Rechnung.
- Technische Werte rechnet Kraken weiter, z. B. Urlaubskonto und Lohnabgleich.
- Das Anonymisieren lässt sich nicht rückgängig machen. Datensicherungen enthalten die Daten, bis sie nach ihrem Zyklus
  überschrieben werden. Das gehört ins Löschkonzept.

### Löschvorschläge

Hier erscheint, was sich nach Ablauf der Fristen anonymisieren lässt und bei dem nichts mehr offen ist:

- ehemalige Mitarbeiter, deren Personalunterlagen und Belege abgelaufen sind;
- **Personen** (Kontakte, die keine Firma sind), deren Belege abgelaufen sind und die seit der Frist für Anfragen nicht
  mehr geändert wurden;
- Leads und Tickets ohne Kontakt nach Ablauf der Frist für Anfragen.

Auswählen, Grund eintragen, **Ausgewählte anonymisieren**. Was nicht geht, wird je Person mit Grund gemeldet.

Am Anfang jedes Monats bekommen alle mit dem Recht „Datenschutz“ und die Administratoren eine Benachrichtigung, wenn
etwas fällig ist.

Firmen sind keine natürlichen Personen und erscheinen nicht. Ihre Ansprechpartner sind eigene Kontakte und erscheinen.

### Protokoll

Jede Auskunft und jedes Anonymisieren mit Zeit, Benutzer, Anlass und Umfang. Die Person erscheint nur mit ihrer Nummer
(z. B. „Kontakt K000123“), nicht mit Namen. So bleibt das Protokoll auch nach dem Anonymisieren aufbewahrbar
(Rechenschaftspflicht, Art. 5 Abs. 2 DSGVO).

### Technik

- **Datenbank** (Migration 0168):
  - Fristen: `privacy_retention`;
  - offene Vorgänge: `privacy_open_business`;
  - Anonymisieren: `privacy_anonymize_partner`, `…_employee`, `…_lead`, `…_ticket`, `…_user`;
  - Löschvorschläge: `privacy_due`;
  - Erinnerung: `privacy_remind`;
  - Sperren für anonymisierte Datensätze: Trigger `privacy_anonymized_guard` und `privacy_partner_use`.
- **Archivkopien** von Belegen (`purpose = 'archive'`) schützt `attachment_guard` vor Änderung und Löschen.
- **API:** `apps/api/src/privacy`, Endpunkte unter `/api/privacy/…`.
- **Oberfläche:** `apps/web/src/pages/Privacy.tsx`.
