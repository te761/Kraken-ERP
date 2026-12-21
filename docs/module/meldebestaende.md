## Meldebestände und Nachbestellen

Ein **Meldebestand** sagt, ab welcher Menge ein Artikel in einem Lager oder Fahrzeug nachbestellt wird, und bis zu
welcher Menge. Kraken rechnet laufend den **erwarteten Bestand** und schlägt vor, was zu bestellen oder nachzufüllen ist:
je Lieferant eine Bestellung, je Fahrzeug eine Materialanforderung aus dem Lager.

Gehört zum Modul **Einkauf** (Einstellungen › Module).

### Meldebestand anlegen

Lager › **Meldebestände**, oder am Lagerort unter „Meldebestände“, oder am Produkt unter „Lager und Einkauf“.

| Feld | Bedeutung |
| --- | --- |
| Produkt | nur Lagerprodukte |
| Lagerort | ein Lager oder ein Fahrzeug. Gezählt wird der Bestand samt Regalen und Fächern darunter. |
| Meldebestand | erreicht oder unterschreitet der erwartete Bestand diese Menge, wird nachbestellt |
| Höchstbestand | aufgefüllt wird bis zu dieser Menge; muss über dem Meldebestand liegen |
| In Vielfachen von | z. B. 100 für Ringe zu 100 m oder die Verpackungseinheit; leer = genau bis zum Höchstbestand |
| Nachfüllen aus Lager | für Fahrzeuge: statt zu bestellen eine Materialanforderung aus diesem Lager |
| Lieferant | leer = Hauptlieferant des Produkts, sonst der günstigste Lieferantenpreis |

Je Produkt und Lagerort gibt es einen Meldebestand. Das Unternehmen kommt vom Lagerort.

**Für mehrere Fahrzeuge:** Am Lagerort „Meldebestände übernehmen“ kopiert die Meldebestände eines anderen Lagerorts,
z. B. vom ersten Montagewagen auf die anderen. Was es dort schon gibt, bleibt unverändert.

### Erwarteter Bestand

Die Datenbank rechnet bei jeder Lagerbewegung, Bestellung und Anforderung neu:

**Erwartet = Bestand − kommissioniert + unterwegs**

- **Bestand:** gebuchter Bestand im Lagerort samt Unterplätzen.
- **Kommissioniert:** geplante, noch nicht gebuchte Abgänge.
- **Unterwegs:**
  - offene Mengen aus Bestellungen an diesen Lagerort (Entwurf, zur Freigabe, freigegeben, bestellt);
  - geplante Zugänge;
  - offene Nachfüllungen aus Meldebeständen.

  Bestellungen für eine Materialanforderung zählen nicht, sie sind schon verplant.

Ist **Erwartet ≤ Meldebestand**, steht der Meldebestand auf **Nachbestellen**. Die Menge reicht bis zum Höchstbestand,
aufgerundet auf „In Vielfachen von“. Beispiel: Meldebestand 500 m, Höchstbestand 1.000 m, Vielfache 50 m,
erwartet 370 m: es werden 650 m vorgeschlagen.

### Nachbestellen

Lager › **Nachbestellen** zeigt alle erreichten Meldebestände, gruppiert wie die Belege, die daraus entstehen:

| Gruppe | Beleg | Preis |
| --- | --- | --- |
| **Bestellung** je Lieferant und Lieferort | Bestellung im Entwurf | Preis des Lieferanten, sonst Einkaufspreis des Produkts |
| **Nachfüllen aus dem Lager** je Fahrzeug und Lager | Materialanforderung im Entwurf | Einkaufspreis (Warenwert) |
| **Nicht bestellbar** | – | Produkt ohne Lieferant oder nicht „Kann eingekauft werden“ |

- **Hinweise am Artikel:**
  - Die **Mindestmenge des Lieferanten** hebt die Menge an.
  - Passt die Menge nicht zur **Verpackungseinheit**, steht das als Hinweis da.
  - Beim Nachfüllen steht da, wie viel im Lager frei ist.
- **Vor dem Anlegen:** Mengen lassen sich ändern und Zeilen abwählen.
- **Anlegen:** „Bestellung anlegen“ bzw. „Nachfüllung anlegen“ legt den Beleg je Gruppe an, „Alle ausgewählten anlegen“
  alle auf einmal.
- **Eigener Entwurf:** Hat man beim selben Lieferanten für denselben Lieferort schon einen eigenen Bestellentwurf, wird
  er ergänzt. Dasselbe gilt für eine eigene Nachfüllung.
- **Danach:** Die Belege sind Entwürfe: prüfen, dann wie gewohnt bestellen bzw. anfordern. Danach zählen sie als
  „unterwegs“, der Vorschlag verschwindet.
- **Am Meldebestand selbst:** „Jetzt nachbestellen“ tut dasselbe für einen einzelnen Artikel.
- **Rückverfolgung:** Bestell- und Anforderungspositionen zeigen „Aus Meldebestand“. Einen so verwendeten Meldebestand
  kann man archivieren, aber nicht löschen.

**Rechte:**
- Bestellungen legt an, wer Bestellungen anlegen darf.
- Nachfüllungen legt an, wer Materialanforderungen anlegen darf.

### Benachrichtigung

Erreicht ein Meldebestand den Meldebestand, bekommen alle, die Meldebestände bearbeiten dürfen, eine Benachrichtigung:

- **Wann:** spätestens nach 15 Minuten.
- **Inhalt:** eine Nachricht je Unternehmen, z. B. „Meldebestand erreicht: 3 Artikel“, mit den ersten fünf Artikeln und
  einem Link auf „Nachbestellen“.
- **Wie oft:** je Artikel einmal. Erneut erst, wenn der Bestand zwischendurch wieder über dem Meldebestand lag.

Einmal täglich rechnet Kraken alle Meldebestände neu, falls sich etwas ohne Lagerbewegung geändert hat.

### Grenzen

- Keine Verbrauchsprognose aus der Vergangenheit und keine Lieferzeiten: Melde- und Höchstbestand werden von Hand gepflegt.
- Kraken rechnet nicht zwischen Einheiten um: Mindestmenge und Verpackungseinheit des Lieferanten gelten in der Einheit
  des Produkts.
- Materialanforderungen für Projekte zählen beim Fahrzeug nicht als „unterwegs“. Sie gehen in den Verbrauch, nicht in
  den Wagenbestand.

### Technik

- **Migration 0167:**
  - Tabelle `stock_reorder_rules`;
  - Trigger für Prüfung und erwarteten Bestand;
  - Neuberechnung bei Lagerbestand, Lagerbewegungen, Bestellungen, Anforderungen und umgehängten Lagerplätzen;
  - `reorder_refresh_all()` (täglich) und `reorder_notify()` (alle 15 Minuten).
- **API:**
  - `apps/api/src/stock/replenish.ts`: Vorschläge und Belege;
  - `GET`/`POST /api/stock/replenish`;
  - Modell `models/reorder.ts`.
- **Seite:** `apps/web/src/pages/Replenish.tsx` (`/lager/nachbestellen`).
- **Rollen:**
  - **Einkauf** und **Lager** pflegen Meldebestände.
  - **Disposition** und der Dienstzugang (API) lesen sie.
