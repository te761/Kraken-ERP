## Genehmigungen und Auskünfte

Bevor auf einer Baustelle gearbeitet werden darf, muss oft einiges vorliegen: die **Leitungsauskunft** (Bestandspläne
der Leitungsträger), die **verkehrsrechtliche Anordnung** für Absperrung und Beschilderung, die **Aufbruch- bzw.
Sondernutzungserlaubnis** für öffentliche Flächen, eine Baugenehmigung, wasserrechtliche Erlaubnis oder
Kampfmittelfreigabe. Kraken führt sie je Projekt mit Behörde, Aktenzeichen, Gültigkeit und Auflagen – und warnt in der
Einsatzplanung, wenn ein Einsatz ohne gültige Genehmigung geplant ist.

Eigenes Modul **Genehmigungen und Auskünfte** (Einstellungen › Module), App **Projekte**: Menüpunkt Genehmigungen (Liste
und Kalender nach Ablaufdatum); am Projekt stehen sie im Abschnitt „Genehmigungen und Auskünfte“.

> Kraken ersetzt keine Prüfung der Unterlagen. Welche Genehmigungen ein Vorhaben braucht und welche Auflagen gelten,
> entscheiden die zuständigen Stellen; die Hinweise unten nennen die üblichen Fälle.

### Genehmigung anlegen

Projekte › **Genehmigungen** › Anlegen, oder am Projekt.

| Feld | Bedeutung |
| --- | --- |
| Gegenstand | kurz, z. B. „Halbseitige Sperrung Hauptstraße“ oder „Leitungsauskunft Gas/Wasser“ |
| Art | Leitungsauskunft, verkehrsrechtliche Anordnung, Aufbruch-/Sondernutzungserlaubnis, Baugenehmigung/Bauanzeige, wasserrechtliche Erlaubnis, Kampfmittelfreigabe, Natur- und Baumschutz, Ausnahme Lärmschutz/Arbeitszeit, Sonstige |
| Projekt | Pflicht; das Unternehmen kommt vom Projekt |
| Aufgabe / Abschnitt | leer = gilt für das ganze Projekt; sonst betrifft sie nur Einsätze zu dieser Aufgabe (nur Aufgaben des Projekts) |
| Vor Arbeitsbeginn nötig | Standard ja. Nur dann bekommen Einsätze einen Hinweis und kommt die Erinnerung zu geplanten Einsätzen |
| Ort / Bereich | Straße, Hausnummern, Flurstück |
| Verantwortlich | leer = Projektleitung (der Benutzer des Mitarbeiters, der das Projekt leitet); bekommt die Erinnerungen |
| Behörde / Stelle | als Kontakt angelegt, z. B. Straßenverkehrsbehörde, Tiefbauamt, Leitungsträger |
| Aktenzeichen, Gebühr | aus dem Bescheid |
| Gültig ab / bis | leer = ohne Beginn bzw. unbefristet; das Ende darf nicht vor dem Beginn liegen |
| Erinnern (Tage vorher) | Standard 14 – so lange vor dem Ende kommt die Erinnerung, rechtzeitig zu verlängern |
| Auflagen | z. B. Arbeitszeiten, Verkehrszeichenplan, Handschachtung im Leitungsbereich |

Antrag und Bescheid gehören unter **Dateien** an die Genehmigung – Monteure können sie dort auf der Baustelle öffnen.

### Ablauf

| Stand | Wie |
| --- | --- |
| Zu beantragen | beim Anlegen |
| Beantragt | **Beantragt** mit Datum (nicht in der Zukunft) und, falls schon bekannt, Aktenzeichen |
| Erteilt | **Erteilt** mit Datum der Erteilung (nicht vor dem Antrag, nicht in der Zukunft), Gültigkeit und Auflagen |
| Abgelehnt | **Abgelehnt** mit Grund; danach geänderten Antrag stellen: **Beantragt** (der Grund bleibt in den Notizen) |
| Abgelaufen | von selbst, sobald „gültig bis“ vorbei ist (beim Speichern und jede Nacht) |
| Erledigt | **Erledigt**, wenn sie nicht mehr gebraucht wird (z. B. Arbeiten fertig); dann gesperrt, **Wieder öffnen** möglich |

**Verlängert** trägt ein neues Ende ein (und ggf. geänderte Auflagen); eine abgelaufene Genehmigung ist dann wieder
erteilt. Jeder Schritt steht mit Datum in den Notizen.

### Hinweis in der Einsatzplanung

Jeder Einsatz auf einem Projekt wird gegen dessen **vor Arbeitsbeginn nötige** Genehmigungen geprüft (die des ganzen
Projekts und die der Aufgabe des Einsatzes; erledigte und archivierte zählen nicht). Am Einsatz steht dann
**„Genehmigung fehlt“** mit dem Grund, z. B.

- „Halbseitige Sperrung Hauptstraße: noch nicht beantragt“ bzw. „beantragt, noch nicht erteilt“ bzw. „abgelehnt“,
- „… gilt erst ab 05.01.2027“ – der Einsatz beginnt vor der Gültigkeit,
- „… gültig nur bis 31.01.2027“ – der Einsatz endet danach (auch bei abgelaufenen Genehmigungen).

Auf der **Plantafel** ist der Einsatz rot markiert (Mauszeiger auf dem Balken oder Antippen zeigt den Grund), im **Kalender** der
Einsatzplanung hervorgehoben. Kraken prüft neu, sobald der Einsatz verschoben oder einem anderen Projekt bzw. einer
anderen Aufgabe zugeordnet wird und sobald sich an einer Genehmigung des Projekts etwas ändert (Stand, Gültigkeit,
„vor Arbeitsbeginn nötig“, Aufgabe, Löschen). Der Hinweis verhindert nichts – geplant werden darf auch vorher, z. B.
sobald der Antrag gestellt ist.

### Erinnerungen

Täglich (Job „permit_remind“, nur mit eingeschaltetem Modul), Thema Projekte, an die Verantwortliche bzw. den
Verantwortlichen; ist niemand (aktiv) eingetragen, an die Projektleitung, sonst an alle mit dem Recht „permit.write“ im
Unternehmen:

- **Genehmigung läuft ab**: erteilt, Ende in höchstens „Erinnern (Tage vorher)“ Tagen – einmal je Ende (nach dem
  Verlängern also wieder), mit der Zahl der danach noch geplanten Einsätze.
- **Einsätze ohne gültige Genehmigung**: in den nächsten 7 Tagen sind Einsätze geplant, die die Genehmigung nicht
  abdeckt (nicht beantragt, noch nicht erteilt, abgelehnt oder außerhalb der Gültigkeit) – einmal je erstem betroffenen
  Tag und Stand: nach dem Antrag kommt also noch eine, solange er nicht erteilt ist.

### Rechte

| Rolle | Genehmigungen |
| --- | --- |
| Disposition (Projektleitung) | lesen, anlegen, ändern, löschen |
| Monteur, Faktura, Dienstzugang (API) | lesen |

Monteure sehen die Genehmigungen samt Dateien (z. B. die Leitungsauskunft mit Plänen) und den Hinweis am Einsatz.

### Technik

Migration `0176_permits.sql`: Tabelle `permits`, Spalte `assignments.permit_warning`. Regeln im Trigger `permit_logic`
(Projekt und Aufgabe, Verantwortliche, Daten, Ablehnung mit Grund, erteilt ↔ abgelaufen nach Datum); Hinweis am Einsatz
aus `permit_issues()` im Trigger `assignment_permit_check`, nach Änderungen an Genehmigungen neu in
`permit_assignments_refresh`; Erinnerungen in `permit_remind()` (täglicher Job). Modell in
`apps/api/src/models/permits.ts`.
