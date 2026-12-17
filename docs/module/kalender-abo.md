## Kalender-Abos (Outlook, Google, Handy)

Mit einem **Kalender-Abo** erscheinen Termine aus Kraken im eigenen Kalender – in Outlook, Google Kalender, auf dem
iPhone, unter Android oder in Thunderbird. Der Kalender holt sie regelmäßig über eine geheime Adresse ab (Format ICS,
RFC 5545) und hält sie aktuell. Geändert wird weiterhin in Kraken; im Kalender sind die Termine nur zum Lesen.

Zu finden im Benutzermenü oben rechts unter **Kalender-Abos**.

### Mein Kalender

Die eigenen Termine. Was hineinkommt, wählt jeder selbst:

| Quelle | Inhalt | nötiges Recht |
| --- | --- | --- |
| Einsätze | eigene Einsätze aus der Einsatzplanung mit Projekt, Aufgabe, Fahrzeug, Einsatzort und Hinweis | Einsätze lesen oder eigene Zeiterfassung |
| Abwesenheiten | eigener Urlaub usw.; beantragte als „vorläufig“, genehmigte fest; abgelehnte und stornierte nicht | eigene Abwesenheiten oder Abwesenheiten lesen |
| Fristen meiner Aufgaben | Aufgaben mit Frist, bei denen man Ausführender ist, solange nicht erledigt | Aufgaben lesen |
| Vor-Ort-Termine | eigene Termine aus dem Vertrieb (Leads), solange offen; Dauer 1 Stunde | Leads lesen |
| Schulungstermine | Präsenzschulungen, zu denen man eingeladen ist | eigene Schulungen oder Schulungstermine lesen |
| Maßnahmen Arbeitsschutz | Maßnahmen aus Begehungen, für die man verantwortlich ist, bis zur Erledigung | Maßnahmen lesen |
| Wartungen aus Serviceverträgen | nächste Wartung der Verträge, für die man zuständig ist | Serviceverträge lesen |
| Prüftermine meiner Arbeitsmittel | nächste Prüfung der Arbeitsmittel, die man hat oder die im eigenen Fahrzeug liegen ([Prüfungen der Arbeitsmittel](pruefungen-arbeitsmittel.md)) | Arbeitsmittel lesen |
| Termine meines Fahrzeugs | geplante Werkstatt- und Prüftermine (HU, UVV …) des Fahrzeugs, das man fährt | eigener Fuhrpark oder Fahrzeugtermine lesen |
| Gesetzliche Feiertage | Feiertage des Bundeslands des Unternehmens (standardmäßig aus) | – |

Einsätze, Abwesenheiten, Aufgaben, Schulungen, Arbeitsmittel und das Fahrzeug hängen am **Mitarbeiter**: Der Benutzer muss mit einem
Mitarbeiter verknüpft sein. Was nicht geht, zeigt die Seite mit Grund an.

Fristen, Wartungen und Feiertage sind ganztägig und blockieren keine Zeit („frei“); Einsätze und Abwesenheiten schon.

### Kalender einer Ansicht

Jeder Kalender in Kraken (Einsätze, Abwesenheiten, Projekte, Fahrzeugtermine, Schulungstermine, fällige Rechnungen …)
lässt sich abonnieren: In der Kalender-Ansicht oben auf **Abonnieren** klicken. Übernommen werden die Filter der Ansicht,
z. B. der gewählte Mitarbeiter oder ein Suchtext. Beispiele: alle Einsätze einer Kolonne für den Bauleiter, die
Abwesenheiten des Teams, die HU-Termine des Fuhrparks.

Abgelehnte, stornierte und erledigte Einträge fehlen. Was in Kraken als Hinweis markiert ist, steht im Titel, z. B.
„– noch nicht genehmigt“ oder „– überfällig“.

### Was im Abo steht

- **Zeitraum:** 60 Tage zurück bis gut ein Jahr voraus, höchstens 2000 Termine je Abo.
- **Mit Einzelheiten** (Standard): Titel, Ort, Beschreibung und ein Link zum Eintrag in Kraken.
- **Ohne Einzelheiten:** nur „Einsatz“, „Abwesend“, „Frist“ … ohne Ort und Beschreibung – z. B. für einen privaten
  Kalender, in dem nur zu sehen sein soll, wann man belegt ist.
- **Rechte:** Es gilt bei jedem Abruf der aktuelle Stand. Fällt ein Recht weg, fehlt die Quelle (Mein Kalender) bzw. der
  Abruf wird abgelehnt (Kalender einer Ansicht). Feldrechte gelten wie in der Oberfläche.
- **Aktualisierung:** Kraken empfiehlt dem Kalender stündliches Abrufen. Wie oft er tatsächlich abruft, bestimmt das
  Programm – Google Kalender z. B. nur alle paar Stunden. Darauf hat Kraken keinen Einfluss.

### Einbinden

| Kalender | So geht es |
| --- | --- |
| Outlook (Windows, Web) | „In Kalender-App öffnen“, oder: Kalender › Kalender hinzufügen › Aus dem Internet abonnieren › Adresse einfügen |
| Google Kalender | im Browser: Weitere Kalender (+) › Per URL › Adresse einfügen. Erscheint danach auch in der App unter Android. |
| iPhone, iPad, Mac | „In Kalender-App öffnen“, oder: Einstellungen › Kalender › Accounts › Account hinzufügen › Andere › Kalenderabo hinzufügen |
| Thunderbird | Neuer Kalender › Im Netzwerk › Adresse einfügen |

Die Seite zeigt je Abo eine **Vorschau** der nächsten Termine und wann und von welchem Programm es zuletzt abgerufen wurde.

### Sicherheit und Datenschutz

- **Die Adresse ist der Schlüssel.** Wer sie kennt, sieht die Termine – ohne Anmeldung, denn Kalender-Programme können
  sich nicht anmelden. Nicht weitergeben. Ist sie in falsche Hände geraten: **Neue Adresse** – die alte liefert sofort
  nichts mehr. **Löschen** beendet das Abo.
- Kraken speichert vom Schlüssel nur einen SHA-256-Wert zum Nachschlagen und die Adresse verschlüsselt (mit
  `SECRET_KEY`), damit der Besitzer sie wieder kopieren kann. Der mitgelieferte nginx schreibt Abrufe nicht ins
  Zugriffsprotokoll und begrenzt die Abrufe je Client-Adresse (IP).
- Ein gesperrter Benutzer bekommt nichts mehr; beim Anonymisieren (Datenschutz) werden seine Abos gelöscht.
- Die Termine liegen nach dem Abruf auch beim **Anbieter des Kalenders** (z. B. Microsoft oder Google). Wer das nicht
  möchte: Einstellungen › Unternehmen › Datenschutz › **Kalender-Abos erlauben** ausschalten. Dann liefern alle Abos von
  Benutzern mit diesem Hauptunternehmen nichts mehr, und neue lassen sich nicht anlegen.
- Administratoren sehen die Abos eines Benutzers am Benutzer unter „Kalender-Abos“ (ohne Adresse) und sperren sie dort
  mit **Kalender-Abos sperren**.
- Höchstens 20 Abos je Benutzer.

### Technik

- `GET /api/calendar/feed/<Schlüssel>.ics` – ohne Anmeldung, `text/calendar`, Zeiten in UTC, ganztägige Termine als
  Datum. Gleicher Inhalt → gleiches ETag, der Kalender bekommt dann „unverändert“ (304).
- Verwaltung (angemeldet): `GET/POST /api/calendar/feeds`, `PATCH/DELETE /api/calendar/feeds/:id`,
  `POST /api/calendar/feeds/:id/renew`, `GET /api/calendar/feeds/:id/preview`.
- Die Links in den Terminen brauchen `APP_URL` in der `.env`; ohne fehlen sie.
- Tabelle `calendar_feeds` (Migration 0169), für SQL-Dashboards gesperrt.
