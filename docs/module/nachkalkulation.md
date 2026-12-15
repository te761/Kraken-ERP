## Nachkalkulation je Projekt

Was bringt ein Projekt tatsächlich ein? Die Nachkalkulation stellt Erlöse und Kosten aus den vorhandenen Belegen gegenüber. Sie wird bei jedem Aufruf neu gerechnet, gespeichert wird nichts.

- **Öffnen:** Projekte › Nachkalkulation (Übersicht aller Projekte) oder am Projekt der Knopf **Nachkalkulation**. Die Übersicht filtert wie die Projektliste (Status, Geschäftsbereich, Suche). Jede Spalte lässt sich sortieren, die letzte Zeile zeigt die Summen. Gerechnet werden höchstens 500 Projekte auf einmal; bei mehr Treffern zeigt die Seite einen Hinweis.
- **Einzelansicht:**
  - Kennzahlen: Erlöse, Kosten, Ergebnis, Marge, Beauftragt, Noch nicht berechnet (davon freigegebene Aufmaße), Stunden und Obligo.
  - Kosten nach Art, Lohn je Mitarbeiter mit Herkunft der Stunden, Material je Produkt.
  - Die Belege selbst: Eingangsrechnungen, Spesen, Rechnungen, Aufträge und offene Bestellungen, jeweils verlinkt.
  - Hinweise, wo Angaben fehlen: Kostensatz, Stempelung, Einkaufspreis.
- **Recht `project.costing`:** Es braucht dazu das Leserecht an Projekten. Die Rolle **Faktura** hat das Recht, Administratoren sowieso. Wer das Recht nicht hat, sieht weder Menüeintrag noch Knopf, und die Kostensätze bleiben leer – auch im Verlauf und auf der eigenen Mitarbeiterkarte. In SQL-Dashboards fehlen die Kostensätze für alle (wie Lohn- und Privatdaten).
- **Kostensatz je Stunde** (Lohn mit Lohnnebenkosten, ohne Gewinn):
  - am Mitarbeiter eintragen (Abschnitt „Beschäftigung“),
  - sonst gilt die **Vorgabe am Unternehmen** (Abschnitt „Briefbogen: Register & Bank“, bei den übrigen Vorgaben wie der Freigabegrenze im Einkauf).
  - Fehlt beides, zählen die Stunden ohne Kosten, und die Einzelansicht weist darauf hin.

### So wird gerechnet

| Größe | Quelle |
| --- | --- |
| Erlöse | Gebuchte, bezahlte und stornierte Rechnungen netto, Gutschriften abgezogen; ein Storno hebt sich mit seiner Gutschrift auf. Jede Position zählt beim Projekt ihres Auftrags (sonst Aufgabe, sonst verrechneter Abschlag, sonst Projekt der Rechnung). Eine Sammelrechnung verteilt sich so auf ihre Projekte. |
| Lohn | Stunden × Kostensatz, siehe unten. Dazu kommen freigegebene Leistungsboni (Leistungsvorgaben). |
| Material | Lagerbewegungen mit Projekt an den Einsatzort oder in den Ausschuss, Rückgaben abgezogen. Bewertet mit dem Einkaufspreis des Produkts. |
| Fremdleistungen | Freigegebene und bezahlte Eingangsrechnungen netto: Positionen mit Projekt, sonst das Projekt der Eingangsrechnung. Ware, die über einen Wareneingang ins Lager kam, zählt erst beim Ausgeben als Material und nicht noch einmal mit der Rechnung. |
| Spesen | Genehmigte Spesen mit Projekt (Erstattungsbetrag). |
| Obligo | Bestellt (freigegeben, bestellt, geliefert), aber noch nicht als Kosten erfasst: Lagerware bis zum Wareneingang, alles andere bis zur Eingangsrechnung. Nur zur Information, nicht in den Kosten. |
| Beauftragt / Noch nicht berechnet | Aufträge im Status beauftragt oder abgeschlossen, netto, und der Teil davon, der noch nicht berechnet ist. |

**Stunden** werden je Mitarbeiter und Tag wie beim Lohnexport je Kostenstelle ermittelt:

- **Gestempelt:** Die Arbeitszeit des Tages aus der Zeiterfassung wird auf die Einsätze dieses Tages verteilt, nach deren Dauer. Wer vormittags auf Projekt A und nachmittags auf Projekt B eingeplant ist, verteilt seine gestempelte Zeit also auf beide.
- **Ohne Stempelung:** Für vergangene Einsätze zählt die geplante Zeit. An Urlaubs- und Krankheitstagen zählt nichts. Künftige Einsätze und der heutige Tag ohne Stempelung erscheinen nur als *geplant*.
- **Bautagesbericht:** An Tagen ohne jeden Einsatz zählt die Arbeitszeit aus dem Bericht (Beginn bis Ende abzüglich Pause) für jedes Mitglied der Kolonne.

Belege zählen in allen Unternehmen, für die die ansehende Person freigeschaltet ist, auch wenn oben gerade nur eines ausgewählt ist. Belege ohne Unternehmen zählen immer.

Für Programmierer: `GET /api/projects/costing` (Übersicht, Filter wie die Liste: `f.state`, `f.businessAreaId`, `q`) und `GET /api/projects/:id/costing`. Die Rechnung steht in `apps/api/src/projects/costing.ts`.
