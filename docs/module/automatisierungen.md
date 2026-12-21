## Automatisierungen (ohne Programmierung)

Regeln nach dem Muster **„Wenn … und … dann …“**, direkt in Kraken – ähnlich den Automatisierungsregeln von Odoo Studio. Unter **Einstellungen › Automatisierungen** (Recht `automation.*`: Administratoren und die Rolle **Prozessverantwortliche**). Jede Regel zeigt oben einen Satz, der sie in Worten beschreibt, z. B. „Wenn ein Datensatz in „Leads“ angelegt wird → 1. Benachrichtigen („Neue Anfrage {{number}}“)“.

### Wann: Auslöser

| Auslöser | Wann die Regel läuft |
| --- | --- |
| **Datensatz angelegt** | sobald ein Datensatz im gewählten Bereich angelegt wird – über die Oberfläche, die API, den Import oder eine andere Regel |
| **Datensatz geändert** | bei jeder Änderung oder nur, wenn sich eines der gewählten Felder ändert (z. B. „Grund nicht erledigt“) |
| **Status wechselt** | beim Wechsel nach einem der gewählten Status, wahlweise nur von bestimmten Status aus; auch beim Anlegen mit diesem Status |
| **Zeitplan** | stündlich (zur Minute), täglich, werktags (Mo–Fr), wöchentlich (Wochentag) oder monatlich (Tag; 31 = letzter Tag im Monat), Uhrzeit in deutscher Zeit (Sommer- und Winterzeit) |
| **Webformular** | wenn ein Formular einer Website an `https://<kraken>/api/hooks/<adresse>` geschickt wird – nur Administratoren richten es ein |

Die drei Auslöser mit Datensatz stehen nur für Bereiche bereit, die Änderungen melden (die meisten Geschäftsdaten); Zeitpläne gehen für alle.

**Zeitplan – wie ausführen:**
- **je Datensatz:** die Schritte für jeden passenden Datensatz einzeln (z. B. Erinnerung an jeden Lieferanten). Mit **„nur einmal je Datensatz“** kommt jeder Datensatz nur beim ersten Mal dran – gut für „60 Tage vor Vertragsende“.
- **als Zusammenfassung:** einmal mit allen passenden Datensätzen – `{{anzahl}}` und `{{liste}}` (eine Zeile je Datensatz, Aufbau frei wählbar, z. B. `{{number}} {{partnerId}}, fällig {{dueDate|datum}}`). Ohne Treffer läuft nichts.
- **gruppiert:** einmal je Wert eines Feldes, z. B. je Mitarbeiter seine Einsätze der nächsten Woche oder je Projekt die offenen Aufträge – `{{gruppe}}`, `{{gruppe.id}}`, `{{anzahl}}`, `{{liste}}`. Gruppiert nach Mitarbeiter oder Benutzer, kann „die Person der Gruppe“ benachrichtigt werden.
- Sortierung und Höchstzahl (bis 1000) sind einstellbar.

### Und: Bedingungen

Feld, Vergleich, Wert – **alle** Bedingungen müssen zutreffen. Vergleiche: ist, ist nicht, kleiner/vor, höchstens/bis, größer/nach, mindestens/ab, ist gesetzt, ist leer, enthält. Mehrere Werte durch Komma („Status ist offen,zugeteilt“). Werte dürfen Platzhalter enthalten, z. B. „Fällig vor `{{heute-7}}`“. Die Datenbank prüft die Bedingungen wie einen Listenfilter – mit der Sichtbarkeit von „Ausführen als“.

### Dann: Schritte

Der Reihe nach; schlägt ein Schritt fehl, hört die Regel dort auf (alles bis dahin bleibt).

| Schritt | Was er tut |
| --- | --- |
| **Benachrichtigen** | an Rollen, Benutzer, Personen aus Feldern des Datensatzes (Verweise auf Benutzer oder Mitarbeiter, z. B. „Angefordert von“) oder die Person der Gruppe; wahlweise auch an die Vertretung bei Abwesenheit. Jede Person bekommt es so, wie sie es eingestellt hat (App, E-Mail oder beides). Link: ein Weg in Kraken, leer = der Datensatz |
| **Notiz schreiben** | in den Verlauf des Datensatzes, eines verknüpften Datensatzes (z. B. das Projekt der Bestellung) oder des zuvor angelegten |
| **E-Mail senden** | an den Kontakt des Datensatzes und/oder feste Adressen, wahlweise mit dem PDF des Belegs; Antworten gehen an das Unternehmen. Freie Adressen unterliegen `MAIL_RECIPIENTS` und der Versandgrenze |
| **Felder setzen** | am Datensatz, an einem verknüpften oder am zuvor angelegten |
| **Datensatz anlegen** | in einem beliebigen Bereich; danach stehen `{{neu.…}}` und das Ziel „angelegter Datensatz“ bereit |
| **Knopf ausführen** | einen Knopf des Datensatzes drücken (z. B. „Buchen“, „Per E-Mail senden“, „Mahnen“); leere Eingaben werden wie im Dialog des Knopfs vorbelegt |
| **Datensätze suchen** | in einem Bereich mit eigenen Bedingungen – danach `{{gefunden.anzahl}}`, `{{gefunden.liste}}`, `{{gefunden.id}}` und Felder des ersten Treffers. „Nichts gefunden: Regel hier beenden“ ist Standard |

**Werte für Felder:** Text, Zahl (deutsch „1.234,50“ oder „1234.50“), Datum („31.12.2026“ oder „2026-12-31“), Ja/Nein („ja“, „1“, „wahr“), Auswahl über Schlüssel oder Bezeichnung („Privatkunde“), Verweise über die Nummer oder den Namen (genau, Groß-/Kleinschreibung egal – z. B. Quelle „Website“, Kategorie „Störung“). Gibt es den Namen nicht, bleibt das Feld leer und das Protokoll nennt es.

### Platzhalter

Überall in Texten, Werten und Bedingungen, mit einer Auswahlliste neben jedem Feld:

| Platzhalter | Inhalt |
| --- | --- |
| `{{name}}`, `{{number}}` … | Feld des Datensatzes (lesbar: Name eines Verweises, Bezeichnung einer Auswahl) |
| `{{partnerId.email}}` | Feld eines verknüpften Datensatzes (eine Stufe) |
| `{{id}}`, `{{link}}` | Nummer bzw. vollständiger Link zum Datensatz (für E-Mails) |
| `{{heute}}`, `{{heute+7}}`, `{{heute-7}}`, `{{jetzt}}` | Datum (deutsche Zeit) bzw. Zeitpunkt |
| `{{anzahl}}`, `{{liste}}`, `{{gruppe}}`, `{{gruppe.id}}` | Zeitplan als Zusammenfassung bzw. gruppiert |
| `{{eingang.email}}` | Feld des Webformulars |
| `{{neu.number}}` | Feld des zuvor angelegten Datensatzes |
| `{{gefunden.anzahl}}`, `{{gefunden.liste}}`, `{{gefunden.id}}`, `{{gefunden.email}}` | Ergebnis von „Datensätze suchen“ |
| `…\|datum`, `…\|betrag` | Datum als „31.12.2026“, Betrag als „1.234,50 €“ |

Besteht ein Wert nur aus einem Platzhalter, wird der Rohwert übernommen (Nummer, Datum) – `{{partnerId}}` setzt also denselben Kontakt. Unbekannte Platzhalter (Tippfehler) lehnt schon das Speichern ab, mit Schritt und Feld.

### Webformulare

- Adresse aus Kleinbuchstaben, Ziffern und Bindestrich (z. B. `anfrage`). Formulare als normales HTML-Formular (`application/x-www-form-urlencoded`) oder per JavaScript (JSON); jeder Browser darf senden (CORS).
- Antwort `{"ok": true, "nummer": "LD-00012"}` bzw. `400 {"ok": false, "fehler": "…"}`; mit **„Weiterleiten zu“** stattdessen zur Danke-Seite (bei Fehlern mit `?fehler=…`).
- **Schutz vor Robotern:** ein unsichtbares Feld (Standard `website`), das Menschen leer lassen; ist es gefüllt, antwortet Kraken freundlich und legt nichts an. Begrenzungen je Formular und Absender siehe [Betrieb](../betrieb.md#automatisierungen-und-webformulare).
- Unter „Wann“ steht ein **Beispielformular** mit genau den Feldern, die die Regel als `{{eingang.…}}` benutzt – Auswahlfelder (z. B. Kundenart) gleich als Auswahl.

### Ausprobieren und Protokoll

- **„An diesem Datensatz ausführen“** (Nummer eingeben) bzw. **„Jetzt ausführen“** beim Zeitplan: führt die Regel sofort aus, auch wenn sie ausgeschaltet ist – die Schritte wirken wirklich. Ein Webformular probiert man durch Absenden aus.
- **Protokoll** an jeder Regel: Zeitpunkt, Anlass (Änderung, Zeitplan, Webformular, von Hand), Ergebnis (ausgeführt, nichts zu tun, Fehler), Datensatz, Meldung und Dauer; 90 Tage aufbewahrt. „Letzter Lauf“, „Läufe“ und „Letzter Fehler“ stehen in der Liste.
- **Fehler** ohne Zuschauer (Änderung, Zeitplan, Webformular) meldet Kraken „Ausführen als“ – höchstens einmal je Stunde und Regel; ist der Benutzer nicht mehr aktiv, den Administratoren.

### Sicherheit

- **Ausführen als:** Eine Regel handelt mit den Rechten dieses Benutzers – sie sieht nur, was er sieht, und kann nur, was er darf. Wer keine Administratorrechte hat und Auslöser, Bereich, Schritte oder Adresse ändert, wird selbst „Ausführen als“; Administratoren können es frei wählen. Fehlen Rechte für einen Schritt, lehnt schon das Speichern ab und nennt sie („… fehlen Rechte: Rechnungen: Anlegen“).
- **Verlauf:** Änderungen durch eine Regel stehen als „Automatisierung „Name““ unter „Ausführen als“ im Verlauf.
- **Keine Schleifen:** Eine Regel löst sich nie selbst aus; Ketten (Regel A ändert, Regel B reagiert …) enden nach drei Stufen. Läuft eine Regel trotzdem auffällig oft (mehr als 300-mal in 10 Minuten), schaltet Kraken sie aus und sagt Bescheid. Regeln, die nach einem Update nicht mehr passen (z. B. Feld entfernt), schalten sich ebenfalls mit Hinweis aus.
- **Reihenfolge:** Mehrere Regeln zum selben Ereignis laufen nach dem Feld „Reihenfolge“.

### Beispiele und Vorlagenpakete

Das Vorlagenpaket **„Automatisierungen: Beispiele“** (Einstellungen › Vorlagenpakete) bringt 20 fertige Regeln – alle **ausgeschaltet**, zum Anpassen und einzeln Einschalten:

- Einkauf: Bestellung als PDF an den Lieferanten, Erinnerung zwei Tage vor dem Liefertermin, überfällige Lieferungen an den Einkauf, Freigabe nötig (Bestellung, Materialanforderung), Wareneingang als Hinweis am Projekt, „abholbereit“ an die anfordernde Person
- Vertrieb und Kundendienst: Website-Anfrage als Lead (Webformular `anfrage`), neue Anfrage an den Vertrieb, Lead für ein Verlängerungsangebot vor Vertragsende, Service-Formular als Ticket (Webformular `service`)
- Disposition: Auftrag nicht erledigt, offene Aufträge je Projekt (montags), betroffene Einsätze bei Abwesenheit, Wochenplan für jede Person (freitags), Aufmaß freigegeben als Hinweis am Auftrag, überfällige Wartungen
- Arbeitssicherheit: gefährlicher Mangel sofort melden
- Faktura (mit Vorsicht, echte E-Mails an Kunden): Vertragsrechnungen buchen und versenden, Zahlungserinnerung nach 7 Tagen Verzug

Eigene Regeln wandern mit **„Eigene Einrichtung exportieren“** in ein Paket (Rollen mit Namen statt Nummern, ohne einzelne Benutzer). Beim Einspielen kommen sie ausgeschaltet an und laufen als die Person, die einspielt. Gibt es eine Rolle dort nicht, steht ein Hinweis in der Beschreibung der Regel.

### Prozesslandkarte

Am Prozess (Qualität › Prozesslandkarte) lassen sich die Automatisierungen eintragen, die ihn unterstützen; sie stehen dann auf der Prozessseite unter „Automatisiert“.

### Grenzen

Automatisierungen rechnen nicht und verzweigen nicht („wenn … sonst …“ = zwei Regeln mit entgegengesetzter Bedingung). Sie rufen keine fremden Dienste auf – Anbindungen an andere Systeme laufen über die API mit einem API-Schlüssel (Rolle „Dienstzugang (API)“) und die Ereignisse unter `/api/events`.

**Früher: Prozess-Editor (Node-RED).** Er ist entfernt; die mitgelieferten Abläufe gibt es als Beispielregeln (s. o.), alte Formularadressen `/prozesse/hook/<adresse>` funktionieren weiter. Umstieg siehe [Betrieb](../betrieb.md#automatisierungen-und-webformulare).
