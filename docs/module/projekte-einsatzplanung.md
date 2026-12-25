## Projekte, Aufgaben, Einsatzplanung (Stufe 3)

- **Projekte** mit Auftraggeber, Projektleitung, Status, Kostenstelle und optionaler Kurzbezeichnung für die Plantafel.
- **Aufgaben** als Board nach Phasen (Karten ziehen oder Alt + ← / →) oder als Liste. Neue Aufgaben bekommen eine Nummer (A-00001), die erste Phase, den Kunden des Projekts und die Baustellenadresse des Kunden. Felder für Hausanschlüsse wie in Odoo: Netzbetreiber, Belegnummer, EQ_NA, NVP-Status, Anschlusszusage, Angebotsdaten, Besuchsdauer, Ankunftsfenster.
- **Plantafel:** Mitarbeiter als Zeilen, Einsätze als Balken, Woche/Tag/2 bzw. 4 Wochen, Filter nach Abteilung. Ziehen verschiebt (auch zu einem anderen Mitarbeiter), am Rand ziehen ändert die Dauer, Doppelklick legt einen Einsatz 7–16 Uhr an. Überschneidungen werden rot markiert: dieselbe Person doppelt oder ein Fahrzeug gleichzeitig auf zwei verschiedenen Projekten (eine Kolonne im selben Fahrzeug ist kein Konflikt). Ebenso rot: Einsätze auf einem Projekt, dessen vor Arbeitsbeginn nötige Genehmigung fehlt, abgelehnt ist oder die Einsatztage nicht abdeckt ([Genehmigungen und Auskünfte](genehmigungen.md)); der Mauszeiger auf dem Balken nennt den Grund, am Handy ein Tipp auf den Balken (er steht dann im Hinweis über der Tafel).
- Wie die Odoo-Automatisierungen: Ein Einsatz übernimmt das Projekt seiner Aufgabe und die Kurzbezeichnung des Projekts als Label; wird das Projekt gewechselt, zieht ein automatisches Label mit, ein selbst eingetragenes bleibt.
- **Fahrzeuge** als Grundlage; Wartung, Karten und Übergaben folgen in Stufe 7.
- Rolle **Disposition**: plant Projekte, Aufgaben und Einsätze, sieht Stammdaten nur lesend.
- **Nachkalkulation:** Erlöse gegen Lohn, Material, Fremdleistungen und Spesen je Projekt, siehe [Nachkalkulation je Projekt](nachkalkulation.md).
- **Projektzeit:** In der App beim Kommen ein Projekt wählen und unterwegs wechseln; gebuchte Zeit zählt im Lohnexport je Kostenstelle und in der Nachkalkulation beim gebuchten Projekt, sonst nach Einsatzplan ([Projektzeit](nachkalkulation.md#projektzeit-stempelzeit-auf-ein-projekt-buchen)).

