## Geschäftsbereiche, Projektvorlagen und Geräte beim Kunden

Geschäftsbereiche, Projektvorlagen, Geräte-Arten und Steuerhinweise sind Daten. Das Vorlagenpaket „Energie & Netzbau“ bringt z. B. Netzbau, PV privat und Gewerbe, Ladestationen, Wärmepumpen, Zählerwechsel und Marktraumumstellung mit.
- **Geschäftsbereiche** (Einstellungen): sieben Bereiche sind angelegt und frei änderbar. Der Bereich geht von der Vorlage auf das Projekt über, von dort auf den Auftrag und weiter auf die Rechnung (Trigger). Jeder Bereich kann eine **DATEV-Kostenstelle** haben, sie steht im Buchungsstapel als KOST1, wenn das Projekt keine eigene hat.
- **Auswertung** (Faktura › Geschäftsbereiche): je Sparte aktive Projekte (mit überschrittenen Fristen), offene Angebote, Beauftragtes und noch nicht Berechnetes, Umsatz je Monat und Jahr sowie offene Posten.
- **Projektvorlagen mit Schritten** (Einstellungen › Projektvorlagen), angelegt sind PV privat, PV Gewerbe, Ladestation (Wallbox) und Wärmepumpe:
  - Ein Projekt mit Vorlage bekommt jeden Schritt als Aufgabe (Büro, Außendienst oder Meilenstein).
  - Fristen gibt es „x Tage ab Projektbeginn“ oder „x Tage nach Erledigung von Schritt …“, z. B. Marktstammdatenregister 30 Tage nach der Inbetriebnahme.
  - Die Datenbank setzt Folgefristen, sobald ein Schritt erledigt ist, und verschiebt Fristen mit dem Projektbeginn (außer von Hand geänderte).
  - Sie führt Fortschritt und nächste Frist am Projekt.
  - Erinnerung geht an Projektleitung und Zugewiesene: einmal am Vortag bzw. Fälligkeitstag, einmal wenn die Frist überschritten ist (täglicher Job, über die Benachrichtigungen).
  - Knopf „Erledigt“ an der Aufgabe.
- **Geräte beim Kunden** (Projekte › Geräte beim Kunden): PV-Module, Wechselrichter, Speicher, Wallboxen, Wärmepumpen und Zähler mit Seriennummer.
  - Seriennummer eintippen, mit dem Handscanner oder mit der Kamera erfassen.
  - Kunde, Projekt und Standort kommen aus der Aufgabe. Art, Leistung und Garantie (ab Einbau) kommen aus dem Produkt.
  - Dieselbe Seriennummer gibt es je Produkt nur einmal.
  - „Tauschen“ baut das alte Gerät aus und das neue ein.
  - Die installierte PV-Leistung (kWp) steht am Projekt. Geräte stehen außerdem am Kunden und an der Aufgabe.
- **PV-Nullsteuersatz:** Produkte mit „PV-Nullsteuersatz (§ 12 Abs. 3 UStG)“ bekommen 0 % vorgeschlagen.
  - Positionen mit diesem Produkt und 0 % sind PV-begünstigt, ebenso Abschläge auf solche Aufträge (Datenbank).
  - Die Rechnung trägt dann den Pflichthinweis; die XRechnung führt die Positionen als Kategorie Z.
  - Ob die Anlage begünstigt ist (Betreiber, Größe, Gebäude), entscheidet das Büro mit dem Steuersatz der Position.

