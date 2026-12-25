## Für alle Bereiche

- **Fotos und Dateien** an jedem Datensatz; Fotos werden vor dem Hochladen auf 1600 px verkleinert. Kaputte Bilddateien verhindern keinen Ausdruck; HTML/SVG werden nie im Browser angezeigt, nur heruntergeladen.
- **Notizen** im Verlauf jedes Datensatzes (Ersatz für den Odoo-Chatter).
- **Kalender** (Umschalter „Kalender“ neben Liste/Board/Plantafel) in Zeiterfassung, Wartungsterminen, Unfallberichten, Begehungen, Feststellungen (Maßnahmenfrist), Vorsorge (nächste fällig), Projekten (Beginn–Ende), Aufgaben (Frist), Einsätzen, Bautagesberichten, Bestellungen (Liefertermin), Materialanforderungen (benötigt bis), Rechnungen und Eingangsrechnungen (fällig am), Inventuren. Rote Kante = überfällig bzw. zu prüfen, blass und durchgestrichen = erledigt/storniert, Feiertage an der Tageszahl.
- Für einen weiteren Bereich reicht ein Eintrag im Modell: `calendar: { start, end?, title, color?, filter?, warn?: { field, values?, unless?, empty?, overdue?, label? }, muted?, holidays? }` (FullCalendar, MIT). Feiertage: `GET /api/attendance/holidays?from=&to=`.
- **Navigation wie in Odoo**: Hauptmenü mit „Zu erledigen“ (Überfälliges zuerst und rot), App-Kacheln und Menüsuche, oben die Menüleiste der offenen App (was nicht in die Breite passt, steht unter „Mehr“), Zurück-Knopf auf jeder Seite. Löschen und Archivieren stehen im Formular, bei ausgewählten Einträgen einer Liste, bei Spesen und Tankungen unter „Mehr“.
- **Board „Meine / Alle“:** zeigt nur die Karten, auf denen man selbst steht. Wer in dem Bereich nur liest (z. B. Monteure bei den Aufgaben), startet mit „Meine“, sofern es welche gibt; die Wahl merkt sich der Browser.
- **Leere Spalten:** Steht in keiner Zeile einer Liste etwas in einer Spalte, ist sie ausgeblendet (ab drei Einträgen und nur, wenn die ganze Liste auf eine Seite passt). Der Hinweis unter der Liste nennt sie und blendet sie wieder ein; dauerhaft über „Spalten“ › „Leere Spalten ausblenden“.
- **Formulare am Handy:** Abschnitte lassen sich zuklappen, die Wahl gilt für alle Datensätze des Bereichs. Ganz leere sind von selbst zu und mit „leer“ gekennzeichnet; beim Anlegen ist alles offen, und ein Fehler öffnet seinen Abschnitt.
- **Organigramm** (Umschalter neben der Liste) für Abteilungen mit Leitung und Mitarbeitern und für Mitarbeiter nach Vorgesetzten; für weitere Bereiche ein Eintrag `orgChart: { parent, subtitle?, members? }` im Modell.
- **Aktionen** als Knopf mit Eingabedialog (z. B. „Unterschreiben“), mit Rechteprüfung und Verlaufseintrag; Datensätze können sich nach einer Aktion sperren.

