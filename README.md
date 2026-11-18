# Kraken

**Kraken** ist unser eigenes ERP als Ablösung für Odoo 18 – viele Arme, ein Kopf: Stammdaten, Projekte, Einsatzplanung, Außendienst und Faktura in einem System. Stand: Stufen 1–3 fertig, Außendienst (Stufe 4) und Faktura (Stufe 5) im ersten Ausbau.

## Starten mit Docker

```bash
cp .env.example .env        # Passwörter und Schlüssel eintragen
docker compose up -d --build
```

Danach ist die Oberfläche unter `http://<server>:8080` erreichbar. Beim ersten Start legt das System das Unternehmen und den Administrator aus der `.env` an. Datenbank-Migrationen laufen bei jedem Start automatisch.

| Dienst | Inhalt |
| --- | --- |
| `db` | PostgreSQL 16, Daten im Volume `pgdata` |
| `api` | Backend (Node.js/NestJS), nur intern erreichbar |
| `web` | Oberfläche (React) hinter nginx, leitet `/api` an das Backend weiter |

## Betrieb: Sicherung, Wiederherstellung, Update

Alle Skripte liegen in `scripts/` und werden im Projektordner aufgerufen (Voraussetzung: `docker compose`, `bash`).

**Sicherung** – `scripts/backup.sh` legt unter `backups/JJJJ-MM-TT_HHMMSS/` ab: die Datenbank (komprimiert, auf Lesbarkeit geprüft), die Node-RED-Abläufe, die `.env` (**mit den Schlüsseln `JWT_SECRET`, `SECRET_KEY`, `NODERED_CREDENTIAL_SECRET` – ohne sie sind gespeicherte Zugangsdaten nach einer Wiederherstellung nicht lesbar**) und Prüfsummen. Alle Dateien, Fotos, Unterschriften und Belege liegen in der Datenbank, mehr gibt es nicht zu sichern. Täglich einplanen, z. B. `crontab -e`:

```
30 2 * * * cd /opt/kraken && scripts/backup.sh >> backups/backup.log 2>&1
```

Einstellungen (Umgebung): `BACKUP_DIR` (Standard `./backups`), `BACKUP_KEEP_DAYS` (14; ältere werden entfernt, die neuesten 3 bleiben immer), `BACKUP_AFTER_CMD` (Befehl, der mit dem Sicherungsordner als Argument läuft, z. B. `rsync -a` auf einen zweiten Ort – **eine Sicherung nur auf demselben Server schützt nicht vor dem Ausfall des Servers**). Exit-Code 0 = ok, 1 = fehlgeschlagen, 2 = gesichert, aber die Kopie an den zweiten Ort ist fehlgeschlagen. Jede Sicherung steht im Betriebsprotokoll (Einstellungen › System). Gibt es 48 Stunden keine erfolgreiche Sicherung, melden sich die Administratoren in der App (einmal am Tag).

**Wiederherstellung** – `scripts/restore.sh backups/<Ordner>`: prüft die Prüfsummen, sichert vorsichtshalber den jetzigen Stand noch einmal, spielt die Sicherung in eine **neue** Datenbank ein und tauscht erst danach um – bei einem Fehler bleibt die laufende Datenbank unberührt. Die bisherige Datenbank bleibt als `erp_old_<Zeit>` liegen und wird mit `scripts/drop-old-db.sh erp_old_<Zeit>` gelöscht, wenn alles stimmt. Auf einem neuen Server: Projekt und `.env` (aus `env.backup`) bereitstellen, `docker compose up -d db`, dann `restore.sh`. **Die Wiederherstellung einmal im Quartal auf einem Testserver üben** – eine ungeprüfte Sicherung ist keine.

**Update** – `scripts/update.sh` (oder `--pull` mit vorherigem `git pull --ff-only`): sichert, baut, startet und wartet, bis Kraken antwortet. Migrationen laufen beim Start automatisch. Schlägt etwas fehl, nennt das Skript den Rückweg (alte Version mit `git checkout`, Datenbank mit `restore.sh`).

**Externe Datenbank ohne Docker-Datenbank:** `KRAKEN_DIRECT_DB=postgres://benutzer:passwort@host:5432/erp` setzen; die Skripte arbeiten dann mit `pg_dump`, `pg_restore` und `psql` direkt (müssen installiert sein, gleiche Hauptversion wie der Server). `update.sh` bleibt bei docker compose.

**Überwachung** – Einstellungen › System (nur Administratoren): Version, Migrationsstand, Datenbankgröße, letzte Sicherungen, Hinweise zu fehlender Sicherung, `SECRET_KEY`, `APP_URL`, Mailserver und fehlgeschlagenen E-Mails. Für eine Überwachung von außen genügt `GET /api/health` (liefert `{"status":"ok"}`, prüft die Datenbank; Docker nutzt es als Healthcheck).

Für den Betrieb im Internet gehört ein Reverse-Proxy mit HTTPS davor (z. B. Caddy oder Traefik). Der Proxy muss `X-Forwarded-Proto: https` mitschicken (Caddy und Traefik tun das von selbst, bei nginx `proxy_set_header X-Forwarded-Proto $scheme;`) – nur dann sendet Kraken `Strict-Transport-Security` (ein Jahr, ohne Unterdomänen); über reines http oder direkt auf Port 8080 wird nichts festgeschrieben. Die Oberfläche läuft mit einer strengen Content-Security-Policy (`apps/web/nginx.conf`): Skripte nur aus der App selbst, Anfragen nur an den eigenen Server, Einbetten fremder Seiten verboten; Bilder dürfen von jeder Adresse kommen, damit ein eigener Kartenkachel-Server (`MAP_TILE_URL`) funktioniert. Braucht eine Erweiterung etwas anderes (z. B. ein externes Skript), blockiert der Browser es – die Meldung steht in der Konsole der Entwicklerwerkzeuge.

## Prozess-Editor (Node-RED) absichern

**Prozess-Editor ohne Programmierung (Standard):** Die Function-Bausteine von Node-RED sind keine Sicherheitsgrenze – wer sie nutzen darf, kann im Prozess-Container Befehle ausführen. Deshalb fehlen im Standard alle Bausteine mit Code (Function, exec), Dateizugriff (file, watch), freien Netzverbindungen (http request, tcp, udp, websocket, mqtt) und der E-Mail-Baustein von Node-RED; Kraken-Bausteine, change, switch, template, inject, debug, catch und http in/out bleiben. Alle mitgelieferten Abläufe laufen so (ein Test stellt das sicher). Außerdem entfernt der Editor `NODERED_CREDENTIAL_SECRET` und `NODERED_ADMIN_PASSWORD` nach dem Start aus seiner Umgebung – sonst gäbe sie der Ausdruck `$env("…")` in einem change-Baustein im Klartext aus. Wer „Prozesse bearbeiten“ (`prozesse.edit`) hat, kann dann **nur noch Kraken-Aktionen auslösen, mit den Rechten des Dienstzugangs** (der Benutzer des API-Schlüssels im Kraken-Baustein) – diesem Benutzer deshalb nur die Rechte geben, die die Abläufe brauchen; die Aktionen erscheinen unter ihm, nicht unter der bearbeitenden Person. Übrig bleiben außerdem öffentliche Webhooks (begrenzt, s. u.) und Ressourcenverbrauch durch Endlosschleifen (Prozesszahl begrenzt).

**Beim Update:** Gespeicherte Abläufe, die ausgeblendete Bausteine benutzen (z. B. eine Function aus früheren Versionen), laufen nicht mehr. Das steht beim Start im Protokoll des Dienstes `nodered` (`docker compose logs nodered`, Zeile „[Kraken] Gespeicherte Abläufe nutzen Bausteine …“) mit Typen, Anzahl und dem Namen der Abläufe. Dann entweder die Abläufe ohne diese Bausteine umbauen oder `NODERED_ALLOW_CODE=1` setzen.

**Mit `NODERED_ALLOW_CODE=1`** (in `.env`) stehen alle Bausteine wieder bereit (z. B. Function oder E-Mail abrufen per IMAP). Dann ist das Recht `prozesse.edit` **wie ein Serverzugang**: Befehle im Container, Lesen der gespeicherten Zugangsdaten, Aufrufe interner Dienste. Nur an vertrauenswürdige Administratoren vergeben. „Prozesse ansehen“ (`prozesse.view`) ist in beiden Fällen unkritisch.

Was Kraken dafür tut:
- **Anmeldung mit dem Kraken-Konto**, Notzugang über `NODERED_ADMIN_USER`/`NODERED_ADMIN_PASSWORD`. Bestehende Sitzungen werden **jede Minute bei Kraken nachgeprüft**: wird ein Konto deaktiviert oder verliert es das Recht, endet der Zugang nach spätestens einer Minute (Rechte „bearbeiten“ → „ansehen“ gelten ebenso sofort). Ist Kraken gerade nicht erreichbar (z. B. beim Update), bleibt die Sitzung bestehen.
- **Netz:** Node-RED hängt nur am Netz `front` und erreicht die Datenbank nicht; es läuft ohne Linux-Rechte (`cap_drop: ALL`, `no-new-privileges`) und mit begrenzter Prozesszahl. Veröffentlicht ist kein Port – erreichbar nur über den Web-Container unter `/prozesse/`.
- **Begrenzungen im Web-Container:** die öffentlichen Formular-Hooks `/prozesse/hook/…` (Website-Anfrage, Service-Formular – absichtlich ohne Anmeldung) höchstens 30 Anfragen je Minute und Adresse (Spitze bis 20 mehr) und 1 MB je Anfrage, die Anmeldung am Editor 10 Versuche je Minute und Adresse.
- **Der Editor ist nur aus dem Firmennetz erreichbar:** `/prozesse/` (Editor und Anmeldung) antwortet Adressen außerhalb der privaten Netze mit 403; die Formular-Hooks bleiben offen. Als Client-Adresse gilt die erste Adresse in `X-Forwarded-For` von rechts, die nicht zu einem vertrauten Proxy gehört – nur von Proxys in privaten Netzen wird der Kopf überhaupt beachtet, ein Client kann ihn also nicht erfinden. Der Proxy davor muss `X-Forwarded-For` setzen (Caddy und Traefik tun das; bei nginx `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`). **Anpassen** (z. B. VPN-Netz freigeben, Proxy mit öffentlicher Adresse als vertraut eintragen, Beschränkung abschalten): `apps/web/kraken-network.conf` als eigene Datei einhängen – `- ./mein-netz.conf:/etc/nginx/kraken/network.conf:ro` beim Dienst `web`. Den Port 8080 nicht direkt ins Internet stellen. Wegen dieser Adresse sieht auch die API (Anmelde-Sperre je Adresse) jetzt die echte Client-Adresse statt der des Proxys.
- Node-RED sperrt einen Namen nach 5 Fehlversuchen für 10 Minuten (auch bei richtigem Passwort).
- Abhängigkeiten: `body-parser` und `multer` sind auf behobene Versionen angehoben (`overrides` in `apps/nodered/package.json`). Der E-Mail-Baustein (`node-red-node-email`) bringt eigene, ältere Mail-Bibliotheken mit, die sich nicht überschreiben lassen – nur nutzen, wenn nötig, und keine Adresslisten aus ungeprüften Eingaben verwenden.

## Rechnungseingang und Kundendienst per E-Mail einrichten

1. In Kraken unter Einstellungen › Unternehmen die Rechnungsadresse (z. B. `eingangsrechnungen@firma.de`) und die Kundendienst-Adresse (z. B. `service@firma.de`) eintragen.
2. In `.env`: `INBOX_SMTP_BIND` = Adresse des Servers im Firmennetz, am besten `INBOX_SMTP_USER`/`INBOX_SMTP_PASSWORD` setzen; `docker compose up -d`.
3. Im Mailserver (Exchange: Connector/Transportregel, Postfix: `transport_maps`) Mails an diese Adressen per SMTP an `server:2525` weiterleiten (mit der Anmeldung aus Schritt 2). Anhänge an die Rechnungsadresse werden Eingangsrechnungen, Mails an die Kundendienst-Adresse oder die Adresse eines Ticket-Teams (Tickets › Ticket-Teams, z. B. `it@firma.de`) Tickets.

Kraken nimmt nur Mails an die eingetragenen Adressen an und nur von erlaubten Rechnern (`INBOX_SMTP_ALLOW`, Standard private Netze). **Ohne Anmeldung (`INBOX_SMTP_USER`/`INBOX_SMTP_PASSWORD`) kann jeder Rechner, der den Port erreicht, Mails einliefern** – und hinter Docker erscheinen alle mit der Adresse des Docker-Netzes, die Absenderliste schützt dann nicht; wird der Port im Netz veröffentlicht (`INBOX_SMTP_BIND`), warnt Kraken im Protokoll. Gegen Überlastung gilt: höchstens 30 MB je Mail (größere werden nur gelesen und verworfen, nicht gespeichert), 10 gleichzeitige Verbindungen, 120 Mails je Minute und Rechner, höchstens 50 wartende Mails und 3 GB in 24 Stunden – darüber antwortet Kraken „später erneut“ (die Einstellungen stehen in `.env.example`); zehn falsche Anmeldungen sperren einen Rechner für zehn Minuten. Anhänge werden mit Grenzen gelesen: Bilder bis 120 Mio. Pixel (PNG, JPEG, BMP, WebP, TIFF), die Suche nach der eingebetteten Rechnungs-XML läuft in einem eigenen Thread mit Zeit- und Speichergrenze, die Texterkennung bricht nach 2 Minuten ab. Eine Mail, bei der die Verarbeitung dreimal abbricht (z. B. Absturz), wird nicht weiter versucht, sondern als „Fehler“ markiert – dann die Anhänge prüfen und die Rechnung von Hand erfassen. Die Texterkennung läuft im API-Container (ein Scan braucht einige Sekunden); Mails werden erst gespeichert, dann bestätigt und danach verarbeitet – auch nach einem Neustart.

## Stempel-Kiosk mit RFID-Ausweisen einrichten

1. Einstellungen › Benutzer: Benutzer für das Gerät anlegen (z. B. „Kiosk Eingang Halle“), Rolle **Zeiterfassung (Terminal)** – darf nur stempeln. Dort „API-Schlüssel erzeugen“.
2. Am Tablet oder Bildschirm am Eingang `http://server:8080/kiosk` öffnen, Schlüssel und Gerätenamen eintragen. Am besten im Vollbild-/Kiosk-Modus des Browsers.
3. USB- oder Bluetooth-RFID-Leser anschließen, der die Ausweisnummer **wie eine Tastatur tippt** und mit Enter abschließt (die meisten 125-kHz- und 13,56-MHz-Leser können das ab Werk).
4. Bei jedem Mitarbeiter unter „Zeiterfassung“ die Ausweisnummer eintragen (am einfachsten: Ausweis an den Kiosk halten, die angezeigte unbekannte Nummer übernehmen). Leerzeichen, Groß/klein und führende Nullen spielen keine Rolle.

**Terminals mit eigenem Speicher** (z. B. an der Baustelle) buchen über `POST /api/attendance/badge` mit `{"badge":"…","at":"2026-11-05T06:58:00+01:00","device":"Tor 2"}` und demselben API-Schlüssel – höchstens 7 Tage zurück und in zeitlicher Reihenfolge. Der Kiosk macht das ohne Netz genauso: Buchungen werden im Gerät mit Uhrzeit gemerkt und übertragen, sobald das Netz wieder da ist.

## Benachrichtigungen per E-Mail einrichten

In `.env` den Mailserver der Firma eintragen (`MAIL_SMTP_HOST`, `MAIL_SMTP_PORT`, Anmeldung, `MAIL_FROM`) und `APP_URL` auf die Adresse von Kraken setzen; `docker compose up -d`. Danach wählt jeder Benutzer unter **Benachrichtigungen** (Glocke), ob er in der App, per E-Mail oder auf beiden Wegen Bescheid bekommt – optional an eine andere Adresse als sein Login. Administratoren können das auch am Benutzer einstellen. Ohne Mailserver landet alles in der App. Derselbe Mailserver verschickt Rechnungen und Mahnungen an Kunden (Absendername = Unternehmen, Antworten an dessen E-Mail-Adresse) – für die Zustellbarkeit SPF/DKIM für die Absenderdomain von `MAIL_FROM` einrichten.

## Anmeldung über Active Directory, LDAP oder Microsoft/Keycloak (OIDC) einrichten

Unter **Einstellungen › Anmeldedienste** einen Dienst anlegen, „Verbindung testen“, Gruppen den Rollen zuordnen – fertig. Der Administrator mit Kraken-Passwort bleibt immer als Notzugang (die eigene Anmeldung lässt sich nicht umstellen). Fehler der Verzeichnisse (Adresse, Port, Fehlertext des Servers) stehen im Protokoll der API (`docker compose logs api`, „Anmeldung“), die Anmeldeseite zeigt nur eine allgemeine Meldung. Gibt der Anbieter `email_verified = false` an, wird die E-Mail nicht zum Verknüpfen von Konten und für die Domain-Prüfung benutzt (Entra sendet den Anspruch nicht – dort gilt `upn`). Der Start der Anmeldung (`/api/auth/oidc/<Nr>/start`) ist öffentlich und je Adresse auf 30 Aufrufe je Minute begrenzt; die API merkt sich höchstens 5000 offene Anmeldungen.

- **Active Directory / LDAP** (Anmeldung mit Windows-Anmeldename oder E-Mail und Windows-Passwort): Server `ldaps://dc1.firma.local` (oder `ldap://` mit STARTTLS), ein Dienstkonto nur mit Leserechten, Basis-DN. Ohne eigenen Suchfilter sucht Kraken im AD nach `sAMAccountName`, `userPrincipalName` oder `mail` und lässt gesperrte Konten aus; Gruppen kommen aus `memberOf`, auf Wunsch auch verschachtelt. „Anmeldung ausprobieren“ zeigt, was Kraken über eine Person sieht und welche Zuordnungen greifen.
- **Microsoft Entra ID (Microsoft 365)** – Anbieter „Microsoft Entra ID“ wählen:
  1. Im Entra Admin Center › App-Registrierungen › Neue Registrierung: Plattform **Web**, Umleitungs-URI `APP_URL/api/auth/oidc/callback` (`APP_URL` in `.env` muss gesetzt sein; „Verbindung testen“ zeigt die genaue Adresse).
  2. Unter „Zertifikate & Geheimnisse“ ein Client-Geheimnis anlegen; in Kraken **Verzeichnis-ID (Mandant)**, **Anwendungs-ID** und Geheimnis eintragen – den Aussteller setzt Kraken selbst.
  3. Gruppen: unter „Tokenkonfiguration“ den Gruppenanspruch einschalten (Sicherheitsgruppen) und in Kraken die **Objekt-ID** der Gruppe zuordnen. Bequemer: in Kraken „Gruppen mit Namen zuordnen“ einschalten und in der App-Registrierung die delegierte Berechtigung `GroupMember.Read.All` mit Administratorzustimmung erteilen – dann reicht der Gruppenname. Hat jemand mehr als 200 Gruppen (dann lässt Microsoft sie im Token weg), holt Kraken sie über Microsoft Graph (`User.Read` genügt).
  4. Optional **täglicher Abgleich**: Anwendungsberechtigung `User.Read.All` mit Administratorzustimmung erteilen und „Täglich abgleichen“ einschalten – wer in Entra deaktiviert oder gelöscht wird, ist in Kraken gesperrt (Sitzungen sofort ungültig); „Benutzer jetzt abgleichen“ prüft sofort.
  5. Optional „Beim Abmelden auch bei Microsoft abmelden“ (z. B. für geteilte Geräte).
  Kraken merkt sich die Objekt-ID der Person (gleich in allen Anwendungen); als E-Mail dient die E-Mail-Adresse, sonst der Anmeldename (UPN).
- **Andere OIDC-Anbieter** (Keycloak, Authentik, Google …): Aussteller, Client-ID und -Geheimnis eintragen, Rückkehr-Adresse wie oben; Gruppen über einen „groups“-Mapper.
- **Gruppen → Rollen**: AD-Gruppenname (CN) oder DN, bei Entra die Gruppen-ID; `*` gilt für alle. Mit „Nur Mitglieder zugeordneter Gruppen“ kommt sonst niemand hinein; mit „Rollen bei jeder Anmeldung setzen“ steuert das Verzeichnis die Rechte (Austritt aus der Gruppe = Recht weg bei der nächsten Anmeldung). Gruppen können auch Unternehmen freischalten.
- Benutzer entstehen bei der ersten Anmeldung (abschaltbar); Mitarbeiter mit gleicher dienstlicher E-Mail werden verknüpft. Vorhandene Benutzer mit eigenem Kraken-Passwort stellt die Verwaltung am Benutzer unter „Anmeldung über“ um (das Kraken-Passwort wird dabei gelöscht). In Kraken gesperrte Benutzer kommen auch mit gültigem Windows-Passwort nicht hinein.
- Client-Geheimnis und Passwort des Dienstkontos liegen verschlüsselt in der Datenbank (AES-256-GCM, Schlüssel `SECRET_KEY`, sonst aus `JWT_SECRET`) und werden nie angezeigt.

## Daten aus Odoo übernehmen

Der Import übernimmt Kontakte (mit Ansprechpartnern und Bankkonten), Abteilungen, Mitarbeiter, Produktkategorien, Produkte, Fahrzeuge, Aufgabenphasen, Projekte, Aufgaben und die Einsatzplanung (Studio-Objekt `x_assignment`) sowie die Studio-Objekte für Fuhrpark und Arbeitssicherheit: Wartungstermine mit Stichwörtern, Unfallberichte, Begehungen mit Feststellungen und Phasen, Personenschäden mit Körperteilen und Phasen, Vorsorge – und das Lager: Lagerorte, Bestände und Kabelstücke (Eigenmodul `cable_roll`). Auswahlwerte aus Studio werden über ihren Text zugeordnet; was nicht passt, steht unter „Hinweise“ im Bericht. Erledigte Wartungstermine aus Odoo erzeugen keinen zweiten Folgetermin. Jeder Datensatz durchläuft dieselbe Prüfung wie eine Eingabe in der Oberfläche; im Verlauf steht „Odoo-Import“. Über die Odoo-API kommen außerdem die Dateianhänge (bis 15 MB je Datei, Datum bleibt erhalten) und die Notizen/Nachrichten mit Text an Kontakten, Mitarbeitern, Produkten, Fahrzeugen, Projekten, Aufgaben und den Fuhrpark-/Arbeitssicherheits-Objekten mit; Statusmeldungen ohne Text, Verweise auf Webadressen und Dateien an nicht übernommenen Datensätzen (z. B. Rechnungen) bleiben draußen. Im CSV-Export fehlt die Zuordnung, dort entfällt dieser Schritt mit Hinweis. Ein erneuter Lauf aktualisiert nur, was sich in Odoo geändert hat – Odoo und ERP können also eine Weile parallel laufen.

```bash
# Demodaten (fiktiver Netzbau-Betrieb: 44 Kontakte, 21 Mitarbeiter, 31 Produkte, 6 Projekte, 30 Aufgaben,
# 145 Einsätze über zwei Wochen – Termine werden in die aktuelle Woche verschoben –, Lager Musterstadt mit Regalen,
# Fächern, Fahrzeugbeständen und drei Kabelstücken)
docker compose exec api node dist/importer/cli.js --demo

# Live aus Odoo (API-Schlüssel: in Odoo unter Mein Profil › Kontosicherheit › Neuer API-Schlüssel)
docker compose exec -e ODOO_URL=https://firma.odoo.com -e ODOO_DB=firma \
  -e ODOO_USER=import@firma.de -e ODOO_API_KEY=… api node dist/importer/cli.js --odoo

# Aus CSV-Exporten (Odoo: Liste › Exportieren › „Importkompatibler Export“, Datei je Modell, z. B. res.partner.csv)
docker compose cp ./odoo-export api:/tmp/odoo-export
docker compose exec api node dist/importer/cli.js --csv /tmp/odoo-export
```

**Schutz beim Import:** Die Odoo-Adresse muss mit `https://` beginnen – der API-Schlüssel steht im Anfragetext und ginge sonst unverschlüsselt durchs Netz (nur der eigene Rechner ist ausgenommen; `ODOO_ALLOW_HTTP=1` erlaubt `http://` ausdrücklich, z. B. im internen Netz). Umleitungen folgt der Import nicht. Jeder Aufruf hat eine Zeitgrenze (120 s, `ODOO_TIMEOUT_MS`) und Antworten sind auf 256 MB begrenzt. Anhänge werden erst nach ihrer Größe geprüft und nur geladen, wenn sie höchstens 15 MB groß sind. **`--demo` bricht ab, wenn die Datenbank schon eigene Daten enthält** (Kontakte, Mitarbeiter, Projekte oder Produkte ohne Odoo-Herkunft) – es würde erfundene Kunden und Bankkonten danebenlegen; mit `--force` trotzdem. Die Berichtsdatei (`--report`) wird nur für den Benutzer lesbar gespeichert (Rechte 600), sie enthält Namen von Datensätzen.

Am Ende steht ein Bericht: neu, geändert, unverändert, Fehler – und für jeden nicht übernommenen Datensatz der Grund (z. B. ungültige IBAN). Die Demodaten enthalten absichtlich eine falsche IBAN, damit man das sieht. `--report bericht.json` speichert den Bericht, `--strict` beendet mit Fehlercode, sobald etwas nicht übernommen wurde.

Abbildung der Odoo-Felder (u. a.):

| Odoo | ERP |
| --- | --- |
| `l10n_de_datev_identifier_customer` / `l10n_de_datev_identifier` | Debitoren- / Kreditorennummer |
| `customer_rank`, `supplier_rank` | Kunde, Lieferant |
| `property_payment_term_id` | Zahlungsziel in Tagen |
| `x_studio_personnel_number` (sonst `registration_number`) | Personalnummer |
| `private_street_name` + `private_street_number` (sonst aus `private_street` getrennt) | Straße, Hausnummer |
| `employee_type`, `x_studio_weekly_hours` | Beschäftigungsart |
| `type` + `is_storable` | Produktart |
| `project.task.user_ids` (Benutzer) | Ausführende (Mitarbeiter mit diesem Benutzer) |
| `x_studio_grid_operator`, `x_studio_voucher_number`, `x_studio_object_ref`, `x_studio_nvp_*` … | Hausanschluss-Felder der Aufgabe |
| `x_assignment`: Mitarbeiter, Projekt, Fahrzeug, Start/Ende (sonst Datum → 7–16 Uhr), Label | Einsatz |
| `taxes_id` | Umsatzsteuersatz |

**Lager aus Odoo:**

- **Lagerorte** (`stock.location`, `stock.warehouse`): interne Orte werden Lager › Regal › Fach mit ihrem Odoo-Barcode. Odoos Sichtorte („MSTD“, „Physische Lagerorte“) entfallen; der Bestandsort eines Odoo-Lagers heißt wie das Lager (z. B. „Musterstadt“, Kürzel MSTD) und übernimmt beim ersten Lauf das mitgelieferte Hauptlager. Andere interne Orte direkt unter einem Sichtort werden eigene Lager („MSTD – Eingang“). Steht ein Kennzeichen im Namen („Crafter MU-NB 401“), wird es das Fahrzeuglager. Lieferanten-, Kunden-, Inventur- und Ausschussorte zeigen auf die vorhandenen technischen Orte, Transit- und Fertigungsorte werden nicht übernommen.
- **Bestand** (`stock.quant`): Menge je Produkt und Platz, mehrere Lose zusammengefasst. Die Übernahme ist eine gebuchte Bewegung gegen „Inventurdifferenz“ („Übernahme aus Odoo …“) – nachvollziehbar wie jede andere Buchung. Ein erneuter Lauf bucht nur die Differenz; was in Odoo nicht mehr liegt, geht an den übernommenen Orten auf 0. **Bis zur Umstellung gilt damit Odoo für diese Orte** – danach den Import für das Lager nicht mehr laufen lassen. Negative Odoo-Bestände werden mit 0 übernommen, Dienstleistungen und unbekannte Produkte stehen unter „Hinweise“. Varianten (`product.product`) werden über ihre Vorlage zugeordnet, sonst über „[Referenz] Name“.
- **Kabelstücke** (`cable.roll`): Nummer, Kabel, Charge, ursprüngliche und Restlänge, Platz, Status. Das Zuschnittprotokoll (`cable.roll.cut.log`) steht als Text in der Notiz und bucht keinen Verbrauch nach – der ist im Odoo-Bestand schon enthalten. Am Produkt wird „Kabelstücke einzeln verfolgen“ übernommen.

Nummernkreise laufen nach dem Import hinter den höchsten Odoo-Nummern weiter (auch KP- für Kabelstücke). Benutzerkonten werden bewusst nicht übernommen.

## Entwickeln ohne Docker

Voraussetzungen: Node.js 22, PostgreSQL 16 mit Datenbank `erp` (Benutzer/Passwort `erp`).

```bash
cd apps/api && npm install && npm run dev     # API auf Port 3000
cd apps/web && npm install && npm run dev     # Oberfläche auf http://localhost:5173
```

Anmeldung lokal: `admin@example.com` / `admin1234`.

Tests (brauchen eine leere Datenbank `erp_test`, die bei jedem Lauf zurückgesetzt wird):

```bash
cd apps/api && npm test
```

## Aufbau

```
apps/api/src
  db/schema.ts        Tabellen (Drizzle ORM) – eine Quelle für Datenbank und Typen
  db/seed.ts          Grunddaten: Rollen, Nummernkreise, Einheiten, Administrator
  models/*.ts         Modell-Definitionen: Felder, Beschriftungen, Geschäftsregeln
  core/               generische API, Validierung, Rechte, Mandanten, Verlauf
  auth/               Anmeldung, Token, Passwort-Hashing
apps/web/src
  pages/              Startseite, Liste, Formular, Anmeldung
  components/         Felder, Verknüpfungen, Verlauf, Navigation
```

### Das Prinzip: Modelle beschreiben, nicht programmieren

Wie in Odoo wird jedes Fachobjekt einmal beschrieben. API, Validierung, Rechte, Mandantentrennung, Änderungsprotokoll, Listen- und Formularansicht entstehen daraus automatisch. Fachlogik steckt in `hooks` (vor dem Anlegen, vor dem Ändern, nach dem Anlegen) – das ist der Ersatz für Odoo-Automatisierungsregeln und Serveraktionen.

**Neues Modell anlegen** (Beispiel: Fahrzeuge):

1. Tabelle in `apps/api/src/db/schema.ts` ergänzen
2. Definition in `apps/api/src/models/fleet.ts` schreiben (Vorlage: `models/hr.ts`)
3. In `apps/api/src/models/index.ts` registrieren
4. `cd apps/api && npm run db:generate` erzeugt die Migration in `drizzle/`
5. Neu starten – Menüpunkt, Liste, Formular und Rechte sind da

Feldtypen: `char`, `text`, `email`, `phone`, `url`, `int`, `money`, `bool`, `date`, `datetime`, `selection`, `multiselect`, `many2one`, `many2many`, `one2many`, `password`.

### Was schon eingebaut ist

- **Rechte:** Rollen mit Rechten je Modell (Lesen/Anlegen/Bearbeiten/Löschen); wirken sofort ohne Neuanmeldung
- **Mehrere Unternehmen:** Datensätze mit `company_id` sind nur für Benutzer dieses Unternehmens sichtbar; leer = für alle
- **Archivieren statt Löschen** für Stammdaten; Löschen nur, wenn nichts mehr darauf verweist
- **Änderungsprotokoll** jeder Anlage/Änderung mit Benutzer, Zeit, alt → neu (Grundlage für GoBD)
- **Nummernkreise** atomar vergeben: Kontaktnummer, Personalnummer, DATEV-Debitoren (ab 10000) und -Kreditoren (ab 70000)
- **IBAN-Prüfung** (Prüfziffer), Straße und Hausnummer getrennt beim Mitarbeiter (für LODAS)
- Anmeldung mit Schutz gegen Passwort-Raten, Passwörter mit scrypt gehasht
- **Listen:** Spalten ein-/ausblenden (jedes Feld), Breite ziehen (Doppelklick setzt zurück), Einstellungen bleiben im Browser gespeichert
- **Mehrfachauswahl:** markierte Datensätze exportieren, archivieren, wiederherstellen oder löschen
- **Export** jeder Liste nach Excel oder CSV (für deutsches Excel: Semikolon, Komma, Umlaute) mit aktueller Suche und Spaltenauswahl
- **Drucken:** Stammdatenblatt jedes Datensatzes als PDF nach DIN 5008 mit Firmenbriefkopf. Register, Geschäftsführung und Bank pflegt man unter Einstellungen › Unternehmen

Welche Bibliotheken unter welchen Lizenzen verwendet werden: [BIBLIOTHEKEN.md](BIBLIOTHEKEN.md).

### Projekte, Aufgaben, Einsatzplanung (Stufe 3)

- **Projekte** mit Auftraggeber, Projektleitung, Status, Kostenstelle und optionaler Kurzbezeichnung für die Plantafel.
- **Aufgaben** als Board nach Phasen (Karten ziehen oder Alt + ← / →) oder als Liste. Neue Aufgaben bekommen eine Nummer (A-00001), die erste Phase, den Kunden des Projekts und die Baustellenadresse des Kunden. Felder für Hausanschlüsse wie in Odoo: Netzbetreiber, Belegnummer, EQ_NA, NVP-Status, Anschlusszusage, Angebotsdaten, Besuchsdauer, Ankunftsfenster.
- **Plantafel:** Mitarbeiter als Zeilen, Einsätze als Balken, Woche/Tag/2 bzw. 4 Wochen, Filter nach Abteilung. Ziehen verschiebt (auch zu einem anderen Mitarbeiter), am Rand ziehen ändert die Dauer, Doppelklick legt einen Einsatz 7–16 Uhr an. Überschneidungen werden rot markiert: dieselbe Person doppelt oder ein Fahrzeug gleichzeitig auf zwei verschiedenen Projekten (eine Kolonne im selben Fahrzeug ist kein Konflikt).
- Wie die Odoo-Automatisierungen: Ein Einsatz übernimmt das Projekt seiner Aufgabe und die Kurzbezeichnung des Projekts als Label; wird das Projekt gewechselt, zieht ein automatisches Label mit, ein selbst eingetragenes bleibt.
- **Fahrzeuge** als Grundlage; Wartung, Karten und Übergaben folgen in Stufe 7.
- Rolle **Disposition**: plant Projekte, Aufgaben und Einsätze, sieht Stammdaten nur lesend.

### Geschäftsbereiche, Projektvorlagen und Geräte beim Kunden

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

### Vertrieb: Leads von Privat- und Geschäftskunden

- **Leads** (Vertrieb › Leads) für jede Anfrage, ob Privatkunde oder Geschäftskunde, mit Geschäftsbereich, Quelle (Website, Telefon, Empfehlung, Ausschreibung …) und verantwortlicher Person. Ohne Kontakt reichen Name, Firma, Telefon und Adresse aus der Anfrage. Wählt man einen Kontakt, kommen Kundenart und Angaben von dort.
- **Board** mit den Phasen Neu → Vor-Ort-Termin → Angebot → Verhandlung → Gewonnen/Verloren (frei änderbar unter Vertriebsphasen, je Phase Art und Wahrscheinlichkeit). Auf der Karte stehen Sparte, Ort, erwarteter Umsatz, Wiedervorlage (rot, wenn überfällig) und Verantwortliche/r. Dazu ein Kalender der Vor-Ort-Termine.
- Die Datenbank führt den Lead: Status und Wahrscheinlichkeit aus der Phase. Ein Vor-Ort-Termin oder ein Angebot rückt den Lead von selbst vor. Verloren geht nur mit Grund und storniert offene Angebote. Ein gewonnener Lead mit beauftragtem Auftrag lässt sich nicht zurückschieben.
- **Angebot erstellen** legt beim ersten Mal den Kontakt an (Geschäftskunde: Firma und Ansprechpartner) und öffnet das Angebot. Mehrere Angebote sind **Varianten** (z. B. mit und ohne Speicher). Der Lead zeigt das höchste, nicht die Summe.
- **Wahlpositionen** im Angebot: stehen im PDF gesondert („W1, W2 …“) und zählen nicht zur Summe. Nimmt der Kunde sie dazu, Haken vor dem Beauftragen entfernen. Sonst entfallen sie beim Beauftragen.
- **Auftrag erhalten**: angenommenes Angebot wählen, optional Projekt mit Vorlage der Sparte (Schritte und Fristen), Beginn und Leitung. Das Angebot wird beauftragt, die anderen Varianten storniert, der Lead gewonnen. „Beauftragen“ direkt am Angebot gewinnt den Lead ebenso.
- **Wiedervorlage** mit Datum und „was ist zu tun“: am Tag eine Benachrichtigung an die/den Verantwortliche/n, im Hauptmenü unter „Zu erledigen“.
- **Auswertung** (Vertrieb › Auswertung): je Geschäftsbereich und je Quelle Leads, offen, gewonnen, verloren, Abschlussquote, gewonnener Auftragswert, gewichtete offene Summe, Tage bis zum Auftrag. Dazu die Verlustgründe.
- Rolle **Vertrieb**; Leads lösen Ereignisse für Node-RED aus (z. B. Anfragen aus dem Website-Formular anlegen).

### Serviceverträge (Wartung, Service, Miete, Bereitschaft …)

- **Verträge** (Verträge › Serviceverträge) mit Kunde, Geschäftsbereich und verantwortlicher Person. Was der Vertrag abdeckt, sagen Positionen (Preis je Abrechnungszeitraum), Geräte beim Kunden und das vorgesehene Formular – der Code kennt keine Branche.
- **Laufzeit**: Beginn, Mindestlaufzeit, automatische Verlängerung (z. B. um 12 Monate) und Kündigungsfrist. „Kündigung erfassen“ rechnet aus dem Eingangsdatum das frühestmögliche Ende aus (Frist verpasst → Ende der nächsten Verlängerung; unbefristet → zum Monatsende). Kündigung lässt sich zurücknehmen. Die Regeln stehen in der Datenbank (`service_contract_notice_end`, Statusfolge Entwurf → Läuft → Gekündigt → Beendet).
- **Wiederkehrende Rechnungen**: monatlich bis alle 2 Jahre, im Voraus oder nachträglich. Fällige Zeiträume werden als Rechnungsentwürfe angelegt (auch nachgeholt), mit Leistungszeitraum, Vertragsnummer als Kundenreferenz und Zahlungsziel. Endet der Vertrag mitten im Zeitraum, wird anteilig nach Tagen berechnet. Faktura wird benachrichtigt und bucht wie gewohnt.
- **Termine vor Ort**: Intervall (monatlich bis alle 5 Jahre), Vorlaufzeit, geplante Stunden. Rechtzeitig vor dem Termin entsteht eine Aufgabe mit Frist, Einsatzort, Geräteliste und dem **vorgesehenen Formular**, das „Mein Tag“ zuerst anbietet (Vorlagenpaket „Außendienst Basis“ liefert ein allgemeines Wartungsprotokoll). Nach Vertragsende keine Termine mehr.
- **Tageslauf** (auch per Knopf „Fällige abrechnen und Termine anlegen“): verlängert, beendet, erinnert 60 Tage vor einem endgültigen Ende, legt Rechnungen und Termine an. Kalenderansicht der nächsten Termine; Verträge lösen Ereignisse für Node-RED aus.
- **Preisanpassung**: Prozent pro Jahr und Stichtag am Vertrag; am Stichtag passt der Tageslauf alle Positionen an, vermerkt es am Vertrag, benachrichtigt die verantwortliche Person und setzt den nächsten Stichtag 12 Monate später.
- Modul **Serviceverträge** lässt sich ausschalten; Rollen Faktura und Vertrieb pflegen Verträge.

### SEPA-Lastschrift

- **Mandat am Kunden** (Kontakt › Zahlung): Zahlungsart Lastschrift, Mandatsreferenz, Datum der Unterschrift, Bankkonto. Die Datenbank prüft: Referenz nur mit SEPA-Zeichen, Datum nicht in der Zukunft, Konto gehört dem Kunden. Gläubiger-ID am Unternehmen (mit Prüfziffer).
- Neue Rechnungen übernehmen die Zahlungsart des Kunden und tragen den Hinweis auf den Einzug (Vorabankündigung mit Mandatsreferenz und Gläubiger-ID).
- **Lastschrift-Läufe** (Faktura › Lastschrift-Läufe): Einzugstag wählen, „Fällige einsammeln“ übernimmt alle offenen Lastschrift-Rechnungen bis zu diesem Tag (unvollständige Mandate werden mit Grund übersprungen). „Datei erzeugen und verbuchen“ legt die **pain.008-Datei** (SEPA Core, Folgelastschrift) zum Hochladen ins Online-Banking an, bucht die Zahlungen und sperrt den Lauf. Rücklastschriften erfasst man wie gewohnt als Zahlung bzw. im Bankabgleich.
- Das Dateiformat folgt pain.008.001.08; vor dem ersten echten Einzug einmal mit der Bank testen (die Prüfung gegen das offizielle Schema steht noch aus).

### Qualitätsmanagement: Dokumentenlenkung

- **QM-Dokumente** (Qualität › QM-Dokumente) mit Nummer je Dokumentart (VA-001, AA-001, BA-001 …; Arten, Kürzel und Prüffristen frei einstellbar), verantwortlicher Person, Zweck und Geltungsbereich, **Normkapitel** (ISO 9001:2015 und ISO 45001:2018 mitgeliefert, weitere anlegbar).
- **Fassungen**: Inhalt entweder **direkt in Kraken geschrieben** (Editor mit Überschriften, Listen, Tabellen) oder als **Datei** – Word, Excel, PowerPoint werden über Gotenberg (MIT, eigener Docker-Dienst `gotenberg`) zu PDF, PDFs bleiben PDFs; das Original bleibt abrufbar.
- **Ablauf**: Entwurf → *Prüfung* (optional) → *Freigabe* → gültig; Zurückweisen mit Begründung führt zurück in den Entwurf. Prüfen und freigeben kann nur die eingetragene Person (auch ohne QM-Rolle, sie sieht dann nur ihre Fassungen). **Vier-Augen-Prinzip** je Dokumentart. Ab Fassung 2 ist der **Änderungsgrund** Pflicht.
- **Freigegebene Fassungen sind unveränderlich** – auch direkt in der Datenbank (Trigger); Kraken speichert eine **Prüfsumme (SHA-256)** des freigegebenen Inhalts, wer wann geprüft und freigegeben hat. Die vorige Fassung wird automatisch „ersetzt“, nichts geht verloren. Freigegebene Dokumente lassen sich nicht löschen, nur **außer Kraft setzen**.
- **PDF mit Stempel** auf jeder Seite: Firma, Nummer, Titel, Fassung, „gültig ab … – freigegeben von …“, „Ausdruck unterliegt nicht dem Änderungsdienst“; Vorschauen in Prüfung/Freigabe tragen „ENTWURF“.
- **Lesebestätigung**: Verteiler je Dokument (alle Mitarbeitenden, Abteilungen, Rollen); bei jeder neuen Fassung bekommen alle eine Aufforderung mit Frist (14 Tage) und eine Erinnerung danach. QM sieht je Fassung, wer gelesen hat.
- **Wiedervorlage**: nach der Prüffrist der Dokumentart (z. B. 24 Monate) meldet Kraken 30 Tage vorher der verantwortlichen Person; „Geprüft, bleibt gültig“ setzt die nächste Frist, sonst neue Fassung.
- **QM-Handbuch** (`/qm`) für alle Mitarbeitenden: nur gültige Fassungen, Suche auch im Text, Filter nach Art, offene Lesebestätigungen oben, „Gelesen und verstanden“.
- **Prozesslandkarte** (`/qm/prozesse`) für alle: Führungs-, Kern- (als Kette vom Kunden zum Kunden) und Unterstützungsprozesse, Teilprozesse, Prozessverantwortliche, Eingaben/Ergebnisse/Kennzahlen, Ablauf; je Prozess die **gültigen** QM-Dokumente, die Schulungen, die Gefährdungsbeurteilungen und der Ablauf in Node-RED.
- **Ablaufdiagramm in BPMN 2.0** je Prozess (`/qm/prozesse/<Nr>/ablauf`): zeichnen und ändern mit dem Editor von bpmn.io (Pools, Bahnen, Aufgaben, Ereignisse, Gateways, Datenobjekte, Anmerkungen), Dateien aus anderen BPMN-Werkzeugen (.bpmn) laden, als .bpmn oder SVG herunterladen. Anzeige als Vorschau auf der Prozessseite für alle mit QM-Leserecht, Ändern mit dem Recht „Prozesse ändern“. **PDF** (`/api/qm/processes/<Nr>/pdf`, Knopf „PDF“): Seite 1 Prozessbeschreibung (Art, Verantwortliche, Zweck, Eingaben/Ergebnisse, Kennzahlen, Ablauf, mitgeltende Dokumente, Schulungen), danach das Diagramm quer (sehr große Diagramme auf A3); entsteht auf dem Server aus dem gespeicherten Stand, ohne Browser. Dateien mit DOCTYPE/ENTITY und über 2 MB werden abgelehnt.
- **Prüfung und Freigabe der Prozesse**: Knopf „Zur Prüfung einreichen“ auf der Prozessseite erzeugt über die Dokumentenlenkung eine Fassung (Prüfer, Freigeber, Änderungsgrund, gültig ab) mit eingefrorenem Schnappschuss von Beschreibung und Diagramm. Nach der Freigabe sehen Leser nur die gültige Fassung (inkl. gestempeltem PDF); Bearbeiter arbeiten am Arbeitsstand weiter, geänderte Prozesse zeigen „Geändert seit Freigabe“.
- **Gefährdungsbeurteilungen** (§ 5 ArbSchG) und **Risiken und Chancen** (ISO 9001 6.1) – Qualität › Gefährdungsbeurteilungen und Risiken: Nummer GB-/RI-, Gefährdungsfaktoren nach GDA-Leitlinie, Bewertung Wahrscheinlichkeit × Schwere (je 1–5, Risiko rechnet PostgreSQL) vor und nach den Maßnahmen. **Maßnahmen nach STOP** mit zuständiger Person, Frist, Betriebsanweisung und Unterweisung; „Umgesetzt“ plant die **Wirksamkeitskontrolle** (30 Tage), „Nicht wirksam“ braucht einen Grund und meldet sich bei der verantwortlichen Person. Zuständige sehen und erledigen ihre Maßnahmen auch ohne Arbeitsschutz-Rolle. Erinnerungen bei Überfälligkeit und zur Überprüfung (Intervall je Beurteilung). **PDF** zur Dokumentation (§ 6 ArbSchG) mit Unterschriftszeilen.
- **Risikoübersicht** (`/qm/risiken`): Matrix vorher/nachher, höchste Risiken, Chancen, offene Maßnahmen, anstehende Überprüfungen.
- Rollen **Qualitätsmanagement** und **Arbeitsschutz**; Modul lässt sich ausschalten. Ohne `GOTENBERG_URL` werden Office-Dateien ohne PDF ausgeliefert.

### Schulungen und Unterweisungen (LMS)

- **Schulungspflichten** (Schulungen › Schulungspflichten): Kurs, für wen (alle, Abteilungen, **Funktionen** wie Ersthelfer/Stapler/Brandschutzhelfer, einzelne Personen), Wiederholung alle *n* Monate, Erstschulung innerhalb *n* Tagen, Erinnerung vorher, Rechtsgrundlage. Kraken legt daraus die **fälligen Schulungen** je Person an – auch für neue Mitarbeitende und wenn ein Nachweis bald abläuft – und erinnert täglich; Überfälliges geht zusätzlich an Vorgesetzte und Schulungsverwaltung.
- **Kursarten**: *online in Kraken* (Lektionen mit Text, Video/PDF, eingebettetem QM-Dokument wie der Betriebsanweisung, Abschlusstest mit Bestehensgrenze und Erklärungen; gewertet auf dem Server), *Präsenz* (Termin, „fällige Mitarbeitende hinzufügen“, **Unterschriftenliste auf dem Tablet**, Abschluss erzeugt die Nachweise), *extern* (Mitarbeitende laden die Bescheinigung hoch, die Schulungsverwaltung prüft), *SCORM-Paket* (siehe unten).
- **Meine Schulungen** (`/schulungen`) für alle: Fälliges mit Frist, eigene Termine, Nachweise mit **Teilnahmebescheinigung (PDF)**, freiwillige Online-Kurse.
- **Qualifikationsmatrix** (`/schulungen/matrix`): Mitarbeitende × Kurse – gültig, läuft bald ab, fällig, überfällig, abgelaufen, wird geprüft; Filter nach Abteilung. Für Audits und die Planung der nächsten Termine.
- **SCORM 1.2 und 2004**: Kurs › „SCORM-Paket“ – ZIP aus Articulate, iSpring, Captivate, Lectora & Co. hochladen (bis 1 GB), Kraken liest `imsmanifest.xml` (Lerneinheiten, Bestehensgrenze, Startdaten), Vorschau ohne Speichern. Mitarbeitende spielen den Kurs in „Meine Schulungen“ ab; der Stand wird laufend gespeichert (Weitermachen nach Unterbrechung). Bestanden meldet der Kurs selbst – oder „abgeschlossen“ und Punkte über der Grenze des Kurses; bei mehreren Lerneinheiten zählen alle. Ein neues Paket gilt sofort, Nachweise bleiben.
- **Sicherheit bei fremden Kursen**: Die Dateien des Pakets liegen in PostgreSQL und kommen mit `Content-Security-Policy: sandbox` ohne `allow-same-origin` – der Browser gibt ihnen eine eigene, leere Herkunft, auch beim direkten Aufruf. Ein Kurs kommt so weder an die Anmeldung noch an die Kraken-API. Die SCORM-Schnittstelle ([scorm-again](https://github.com/jcputney/scorm-again), MIT) läuft im Kraken-Fenster; im Kurs steckt nur ein Vermittler, der per `postMessage` fragt. Adressen der Dateien enthalten ein signiertes, befristetes Zeichen. nginx liefert `/api/lms/run/` deshalb ohne `X-Frame-Options` aus (siehe `apps/web/nginx.conf`).
- Rolle **Schulungsverwaltung**; Modul lässt sich ausschalten.

### Tickets: Kundendienst und intern (IT, Haustechnik …)

- **Teams je Abteilung** (Tickets › Ticket-Teams): extern für Kunden (z. B. Kundendienst) oder **intern** für Anliegen von Mitarbeitenden (z. B. IT, Haustechnik, Personal). Je Team eigene Kategorien mit Fristen, eine eigene E-Mail-Adresse (z. B. `it@firma.de`), Leitung und Mitglieder – oder einfach eine **Abteilung**: alle ihre Mitarbeitenden mit Benutzerkonto gehören dann dazu. Mitgeliefert: Kundendienst (extern) und IT (intern) mit Kategorien wie „Gerät defekt“, „Zugang und Berechtigung“, „Netzwerk und Telefon“.
- **Wer was sieht:** Tickets der eigenen Teams, Tickets ohne Team und alles, was man selbst bearbeitet, angelegt oder angefragt hat – in Liste, Board, Suche und Dashboards. Alles sehen Administratoren und wer das Recht `ticket.manage` hat. Benachrichtigt werden die bearbeitende Person, sonst das Team.
- **Meine Tickets** (für alle, Recht `ticket.self`, mobil zuerst): Team wählen, Kategorie, kurz beschreiben, wie dringend, Foto anhängen. Die Person sieht ihre Tickets mit Status und den Antworten des Teams (interne Notizen nicht), kann nachfragen und bekommt Antworten und „gelöst“ als Benachrichtigung – keine E-Mail nötig.
- **Tickets** als Board nach Phasen (Neu, In Bearbeitung, Wartet auf Rückmeldung, Gelöst, Storniert – frei änderbar, die Art steuert den Status), mit Team, Kunde oder anfragender Person, Priorität, Kategorie, Gerät, Servicevertrag und Projekt.
- **Eingang:** E-Mail an die Adresse eines Teams wird ein Ticket dieses Teams (Absender wird als Mitarbeiter/in oder Kunde erkannt, Anhänge kommen mit); die Kundendienst-Adresse des Unternehmens geht an das erste externe Team; Webformular über den Node-RED-Ablauf „Service-Formular – als Ticket anlegen“; Telefon und Eingabe von Hand.
- **Fristen je Kategorie** (z. B. Störung: Reaktion 4 h, Lösung 24 h; dringend halbe, niedrig doppelte Zeit); überschrittene Fristen melden sich einmal.
- **Antworten** aus dem Ticket: an Kunden per E-Mail (Betreff mit `[TK-…]`, Antwort-an = Adresse des Teams; die Rückantwort landet ohne Zitat am Ticket). **Wer antworten darf:** eine Mail mit `[TK-…]` im Betreff wird nur dann an das Ticket gehängt (und öffnet es wieder), wenn die Absenderadresse zum Ticket gehört – Kontakt des Tickets, anfragende Person, Kunde und dessen Ansprechpartner, Zuständige und Team, oder eine Adresse, an die aus dem Ticket geschrieben wurde. Sonst entsteht ein **neues Ticket** mit Hinweis „nicht zugeordnet“ (nichts geht verloren, das Ticket bleibt unberührt; bei Bedarf von Hand zuordnen). Ticketnummern zählen hoch und sind leicht zu erraten, die Nummer allein genügt deshalb nicht. Die Absenderadresse selbst prüft der Mailserver, nicht Kraken (SPF/DKIM): wer Nummer **und** eine Adresse des Tickets kennt, kann sie weiterhin fälschen. Die anfragende Person (Mitarbeiter/in) wird aus der Absenderadresse erkannt und am Ticket als „nicht geprüft“ vermerkt; `INBOX_REQUESTER_FROM_SENDER=0` schaltet die Zuordnung ab., an Mitarbeitende als Benachrichtigung in Kraken.
- **Einsatz vor Ort**: Aufgabe mit Adresse (Gerät, sonst Kunde), Ansprechpartner, Formular und Ticketnummer – die Disposition plant sie wie jede andere.
- Übersicht Tickets (offen je Team und Kategorie, Fristen, Eingang nach Kanal); Rolle **Tickets bearbeiten** (Sichtbarkeit über die Teams); Modul lässt sich ausschalten.

### Branchenneutral: eigene Felder, Vorlagenpakete, Module

Kraken selbst enthält keine Branchen-Inhalte. Was ein Betrieb braucht, kommt als Daten dazu:
- **Eigene Felder** (Einstellungen › Eigene Felder, wie Odoo Studio): Feld an einem Bereich anlegen (Text, Zahl, Betrag, Datum, Ja/Nein, Auswahl, Verweis …), mit Abschnitt im Formular, Liste, Suche und Pflicht.
  - Die Werte stehen als JSONB in der Spalte `custom` der Tabelle, mit GIN-Index.
  - Die Datenbank prüft Typ, Pflicht, Auswahlwerte und Verweise (Trigger `kraken_custom_check`) und räumt beim Löschen eines Feldes auf.
  - In API, Export und Node-RED heißt ein Feld `x_<kürzel>`. Filtern, Sortieren und Suchen funktionieren wie bei festen Feldern.
  - Ein Feld kann als „Nummer zum Zuordnen von Belegen“ markiert sein (Aufmaßblätter), und es kann ein Feld aus Odoo übernehmen („Feld beim Import“).
- **Eigene Felder an Positionen** von Aufträgen, Rechnungen, Bestellungen und Eingangsrechnungen (z. B. Kostenstelle). Gleichnamige Felder wandern von der Auftrags- in die Rechnungsposition und von der Bestell- in die Eingangsrechnungsposition (Trigger `kraken_copy_custom`).
- **Eigene Bezeichnungen** (Einstellungen › Eigene Bezeichnungen): Bereiche und Felder umbenennen, z. B. „Aufmaß“ → „Leistungsnachweis“ oder das Feld „Frist“ der Aufgaben → „Fertig bis“. Gilt in Menü, Listen, Formularen, Export und Node-RED; Löschen stellt den Standard wieder her.
- **Vorlagenpakete** (Einstellungen › Vorlagenpakete, `apps/api/packages/*.json`): Geschäftsbereiche, Projektvorlagen mit Schritten, Formulare, eigene Felder, eigene Bezeichnungen, Geräte-Arten, Steuerhinweise und Ticketkategorien.
  - **Eigene Einrichtung exportieren** lädt das alles als Paketdatei herunter; „Paketdatei installieren …“ spielt sie in einem anderen Kraken ein (z. B. vom Test- ins Livesystem). Geschäftsdaten sind nicht enthalten.
  - Installieren legt nur Fehlendes an und lässt sich wiederholen; Voraussetzungen werden mit installiert.
  - Mitgeliefert: „Außendienst: Grundformulare“ und „Energie & Netzbau“.
  - Kommandozeile: `node dist/packages/cli.js install <paket>`; beim Odoo-Import: `--package <paket>`.
- **Module** (Einstellungen › Module): Vertrieb, Geschäftsbereiche/Vorlagen, Einsatzplanung, Tagesberichte, Formulare, Aufmaß, Bankabgleich, Geräte, Lager, Reststücke, Einkauf, Eingangsrechnungen, Fuhrpark, Arbeitssicherheit, Zeiterfassung, Abwesenheiten, Serviceverträge, SEPA-Lastschrift, Tickets und Lohnexport lassen sich ausschalten.
  - Ausgeschaltet heißt: nicht im Menü, Verweise ausgeblendet, API antwortet 404. Die Daten bleiben erhalten.
  - Abhängigkeiten werden geprüft (z. B. Einkauf braucht Lager).
- **Nachschlagetabellen statt fester Listen:** Geräte-Arten (mit „Leistung zusammenzählen“ für die installierte Leistung am Projekt) und Steuerhinweise (Pflichttext auf der Rechnung für Positionen mit passendem Satz).
  - Die Phase „storniert“ ist ein Kennzeichen, kein Name.
  - Formularfelder sagen selbst, aus welchem Feld der Aufgabe sie vorbelegt werden.
- Ein Test schlägt fehl, sobald Branchenbegriffe im Code auftauchen; sie gehören in Vorlagenpakete.

### Suche über alles und Dubletten

- **Suchfeld in der Menüleiste** (Strg+K oder `/`): Kunden, Rechnungen, Verträge, Aufgaben, Geräte … in einem Feld, Treffer je Bereich, Pfeiltasten und Enter. Es gelten Rechte, Unternehmen und Module wie in den Listen; Archiviertes und Nachschlagetabellen erscheinen nicht.
- **Tolerant:** Umlaute und Schreibweisen egal (Müller = Muller = Mueller, ß = ss), Tippfehler bei Namen werden gefunden (Schmitt → Schmidt). Nummern und Kürzel (RE-2026-0012, SV-00004) müssen genau passen. Dieselbe Suche gilt im Suchfeld jeder Liste.
- **PostgreSQL-Bordmittel:** `pg_trgm` und `unaccent`; je Tabelle ein GIN-Trigramm-Index auf die Suchfelder des Modells, den der Server beim Start anlegt oder ersetzt.
- **Dubletten-Hinweis** beim Anlegen von Kontakten und Leads: gleiche E-Mail, gleiche Telefonnummer (auch anders geschrieben: +49 231 … = 0231/…) oder ähnlicher Name. Nur ein Hinweis – speichern geht trotzdem. Bei Leads lässt sich ein gefundener Kontakt mit einem Klick übernehmen.

### Dashboards (wie in Grafana, eingebaut)

- **Je App eine Übersicht** – erster Menüpunkt „Übersicht“ (Faktura: Umsatz, offene Posten, überfällig, Umsatz je Monat und Geschäftsbereich …; Vertrieb, Verträge, Projekte, Einsatzplanung, Außendienst, Einkauf, Lager, Fuhrpark, Arbeitssicherheit, Zeiterfassung, Mitarbeiter, Kontakte, Produkte). Dazu das Beispiel **Geschäftsführung** mit den wichtigsten Zahlen aller Bereiche.
- **Eigene Dashboards** (Recht „Dashboards gestalten“): anlegen, Panels ziehen und in der Größe ändern, privat oder mit Rollen bzw. allen teilen; jedes sichtbare Dashboard lässt sich kopieren und anpassen. Übersichten der Apps ändert, wer „Dashboards mit SQL (Entwicklung)“ hat (Recht `dashboard.manage`); löschen lassen sie sich nicht.
- **Panels ohne Code:** Bereich + Kennzahl (Anzahl, Summe, Durchschnitt …) + Gruppierung (Feld oder Zeitraster) + Filter wie in der Liste (auch `{{heute}}`, `{{heute+30}}`). Darstellung als Kennzahl (mit Vergleich zum Zeitraum davor), Linie, Balken, Ring, Tabelle oder Liste von Datensätzen; Klick führt zur gefilterten Liste. **Jede Person sieht nur, was sie lesen darf** – dasselbe Dashboard zeigt der Geschäftsführung alles und anderen ihren Ausschnitt.
- **Geschäftsbereich oben im Dashboard** (neben dem Zeitraum, steht in der Adresse und lässt sich so verlinken): filtert alle Panels, deren Bereich einen Geschäftsbereich hat – direkt oder über die Verknüpfung (Aufgabe → Projekt). Panels ohne Bezug zeigen „alle Bereiche“.
- **Panels mit SQL** (Recht `dashboard.sql`) für Entwickler, mit Platzhaltern wie in Grafana: `$__timeFilter(spalte)`, `$__from`, `$__to`, `$__interval`, `$__companies`, `$__user`, `$__areaFilter(spalte)`, `$__businessArea`. Erste Spalte = Beschriftung bzw. Zeit, weitere = Werte. Sicherheit: eigene Datenbank-Anmeldung `<datenbank>_reader` (bei jedem Start neues Zufallspasswort), jede Abfrage nur lesend, 15 Sekunden, höchstens 5000 Zeilen; gar nicht lesbar sind Zugangsdaten, Dateien, Notizen, Verläufe, Postfächer, Gesundheits-, Bank- und Lohndaten, Passwörter, private Adressen und Geburtstage; in einzelnen Tabellen fehlen heikle Spalten (IBANs und Mandate, Kartennummern, Freitexte zu Abwesenheiten, OCR-Volltext von Eingangsrechnungen). Lesbar ist nur, was in `apps/api/src/dashboards/access.ts` eingeordnet ist: **eine neue Tabelle bleibt für SQL-Panels gesperrt, bis sie dort eingetragen ist** (beim Start steht eine Warnung im Protokoll, ein Test erinnert daran). Gespeicherte SQL-Panels zeigen allen Betrachtern dasselbe – nur mit Bedacht teilen.
- **Datenmodell** (Dashboards › Datenmodell): jede Tabelle und Spalte mit Bedeutung aus Kraken, erlaubten Werten und Verweisen, suchbar, mit Abfrage-Gerüst zum Kopieren. Die Beschriftungen stehen auch als Kommentare in PostgreSQL – sichtbar in DBeaver, pgAdmin oder Grafana, falls es einmal daneben laufen soll.
- Diagramme mit Apache ECharts (Apache-2.0), Raster mit react-grid-layout (MIT); Farben der Reihen in fester Reihenfolge, für Farbschwäche und dunklen Modus geprüft.

### Für alle Bereiche

- **Fotos und Dateien** an jedem Datensatz; Fotos werden vor dem Hochladen auf 1600 px verkleinert. Kaputte Bilddateien verhindern keinen Ausdruck; HTML/SVG werden nie im Browser angezeigt, nur heruntergeladen.
- **Notizen** im Verlauf jedes Datensatzes (Ersatz für den Odoo-Chatter).
- **Kalender** (Umschalter „Kalender“ neben Liste/Board/Plantafel) in Zeiterfassung, Wartungsterminen, Unfallberichten, Begehungen, Feststellungen (Maßnahmenfrist), Vorsorge (nächste fällig), Projekten (Beginn–Ende), Aufgaben (Frist), Einsätzen, Bautagesberichten, Bestellungen (Liefertermin), Materialanforderungen (benötigt bis), Rechnungen und Eingangsrechnungen (fällig am), Inventuren. Rote Kante = überfällig bzw. zu prüfen, blass und durchgestrichen = erledigt/storniert, Feiertage an der Tageszahl.
- Für einen weiteren Bereich reicht ein Eintrag im Modell: `calendar: { start, end?, title, color?, filter?, warn?: { field, values?, unless?, empty?, overdue?, label? }, muted?, holidays? }` (FullCalendar, MIT). Feiertage: `GET /api/attendance/holidays?from=&to=`.
- **Navigation wie in Odoo**: Hauptmenü mit App-Kacheln und Menüsuche, oben die Menüleiste der offenen App, Zurück-Knopf auf jeder Seite.
- **Organigramm** (Umschalter neben der Liste) für Abteilungen mit Leitung und Mitarbeitern und für Mitarbeiter nach Vorgesetzten; für weitere Bereiche ein Eintrag `orgChart: { parent, subtitle?, members? }` im Modell.
- **Aktionen** als Knopf mit Eingabedialog (z. B. „Unterschreiben“), mit Rechteprüfung und Verlaufseintrag; Datensätze können sich nach einer Aktion sperren.

## Fahrplan zur Odoo-Ablösung

Reihenfolge so gewählt, dass jede Stufe für sich nutzbar ist und Odoo schrittweise abgeschaltet werden kann.

| Stufe | Inhalt | Ersetzt in Odoo |
| --- | --- | --- |
| 1 ✔ | Fundament, Stammdaten, Export, DIN-5008-PDF | Kontakte, Mitarbeiter-Stamm, Produkte, Benutzer |
| 2 ✔ | Odoo-Import für Stammdaten (API und CSV); über die API auch Dateianhänge und Notizen an den übernommenen Datensätzen · offen: Aktivitäten (To-dos im Chatter) | Chatter, Dokumente (Grundfunktion) |
| 3 ✔ | Projekte, Aufgaben (Board), Einsatzplanung (Plantafel mit Abwesenheiten), Fahrzeuge, Geschäftsbereiche, Projektvorlagen mit Fristen und Erinnerung, Geräte beim Kunden, Leistungsvorgaben (Kontingent je Projekt, Tagesvorgabe je Monteur, Tagesleistung in der App, Bonus für Mehrleistung mit Freigabe und LODAS-Übergabe, Einzelaufträge im Projekt zuteilen und zurückmelden, Karte mit Projekten und Aufträgen) | Projekt, Planung, Einsatzplanung (Studio), Eigenentwicklung ZW/MRU |
| 4 ✔ | Mein Tag, Bautagesbericht, Formular-Baukasten mit Hausanschlusskontrolle, Netzbetreiber-Beleg, PSA, LMRA, Übergabeprotokoll, offline, Leistungen aus Formularen ins Aufmaß | Studio-Worksheets |
| 5 ✔ | Leads für Privat- und Geschäftskunden (Board, Wiedervorlagen, Varianten, Wahlpositionen, Auftrag erhalten mit Projekt, Abschlussquote), Angebot, Auftrag, Aufmaß mit Prüfung/Freigabe, Aufmaßblätter hochladen mit Texterkennung und Zuordnung, Rechnung (Aufmaß/Pauschal, Abschlag, Schluss, Sammel, je Beleg), lückenlose Nummern, GoBD-Sperre, Pflichtangaben-Prüfung, Storno, XRechnung/ZUGFeRD (gegen die offiziellen Regeln geprüft), Skonto, Zahlungen und Teilzahlungen, Bankabgleich (camt), Mahnwesen, Versand per E-Mail, SEPA-Lastschrift (Mandate, Einzugsläufe, pain.008) · offen: PDF/A-Prüfung mit veraPDF, pain.008 gegen das offizielle Schema prüfen | CRM, Verkauf, LHInvoice |
| 6 ◐ | ✔ Materialanforderung mit Freigabe ab Betrag und Lieferstatus, Bestellung mit Freigabe und Wareneingang, Lager mit Fahrzeuglagern, Lagerplätze mit QR-Etiketten, Scannen am Handy, Inventur, Kabelstücke, Eingangsrechnungen mit Abgleich, Freigabe und DATEV-Export, Rechnungseingang per E-Mail mit E-Rechnung und Texterkennung, Weiterberechnung an Kunden, Odoo-Import von Lagerorten, Beständen und Kabelstücken · offen: Nachbestellregeln (Großhändler-Schnittstelle entfällt) | Einkauf, Lager, Approvals, cable_roll, Lieferstatus |
| 7 ✔ | ✔ Wartungstermine, Unfallberichte, Begehungen/Feststellungen, Personenschäden, Vorsorge · Dateianhänge (Nachweise, Unfalldokumente) an jedem Datensatz · Tank-/Servicekarten, Tankungen mit Verbrauch und €/km, Kilometerstand, Wartungsintervalle nach km und Zeit, Fahrzeugverträge aller Art, Import von Kartenabrechnungen (CSV) | Fuhrpark, Studio-Objekte |
| ✚ | ✔ Suche über alles (Tippfehler, Umlaute) mit Dubletten-Hinweis; Dashboards je App und eigene (ohne Code oder SQL, nur lesend, Datenmodell) | Suche, Spreadsheet-Dashboards |
| ✚ | ✔ Serviceverträge mit Laufzeit, Verlängerung, Kündigungsfrist, wiederkehrenden Rechnungen (im Voraus/nachträglich, anteilig), Preisanpassung und Terminen vor Ort mit Formular | Abonnements, Field-Service-Wartung |
| ✚ | ✔ Tickets für Kunden und intern (IT …) mit Teams je Abteilung, Meine Tickets, Fristen je Kategorie, Antwort per E-Mail und Einsatz vor Ort | Helpdesk |
| ✚ | ✔ QM-Dokumentenlenkung (Prüfung, Freigabe, Vier-Augen, Lesebestätigung, Wiedervorlage, Normkapitel, Word/Excel → PDF) | Documents / Knowledge (QM-Software) |
| ✚ | ✔ Schulungen (LMS): Kurse mit Inhalten und Tests im System, SCORM-Pakete (1.2 und 2004) abspielen, Zuweisung nach Rolle/Abteilung, Erinnerungen, Schulungsmatrix, Präsenzschulung mit Unterschrift, externe Nachweise, Bescheinigung als PDF · offen: SCORM mit echten Anbieter-Paketen testen | Schulungen (eLearning), Studio |
| ✚ | ✔ QM: Ablaufdiagramme in BPMN 2.0 je Prozess (Editor, .bpmn-Austausch, PDF mit Diagramm) |  bpmn.io |
| ✚ | ✔ QM: Prüfung und Freigabe der Prozesse (Schnappschuss, gültige Fassung, PDF) |  eigene Dokumentenlenkung |
| ✚ | ✔ QM-Prozesslandkarte (Führung/Kern/Unterstützung) und Gefährdungsbeurteilungen/Risiken nach STOP-Prinzip mit Wirksamkeitskontrolle, Risikoübersicht, Rolle Arbeitsschutz | Studio-Objekte Arbeitssicherheit |
| ✚ | ✔ Anmeldung über Microsoft Entra ID (Gruppen über Graph, täglicher Abgleich), andere OIDC-Anbieter und Active Directory/LDAP, mit Gruppen → Rollen | Auth LDAP / OAuth |
| ✚ | ✔ Anpassen ohne Code: eigene Bezeichnungen, eigene Felder auch an Positionen, eigene Einrichtung als Paket exportieren/installieren | Studio |
| ✚ | ✔ Prozess-Editor Node-RED mit Kraken-Bausteinen (inkl. E-Mail mit PDF), Ereignisse aus der Datenbank, API-Schlüssel, 15 fertige Abläufe für die Odoo-Automatisierungen + 4 branchenneutrale Vorlagen (Auftrag nicht erledigt, neue Anfrage, offene Aufträge je Projekt, Zahlungserinnerung – ausgeschaltet), im echten Node-RED getestet | Automatisierungsregeln, Serveraktionen |
| ✚ | ✔ Betrieb: Sicherung (Datenbank, Node-RED, Schlüssel, Prüfsummen, Aufbewahrung, Kopie an zweiten Ort), Wiederherstellung über neue Datenbank mit Tausch, Update mit Sicherung davor und Rückweg, Systemstatus mit Hinweisen und Erinnerung an fehlende Sicherung · offen: Docker-Lauf und Wiederherstellung auf echtem Server üben | docker compose, pg_dump |
| ✚ | ✔ Sicherheitsprüfung: Rechte ohne Rolle über alle Routen geprüft, Anmelde-Sperre je IP, stärkeres Passwort-Hashing mit Erneuerung beim Login, Upload nur mit Anmeldung, Abhängigkeiten aktualisiert · offen: Token-Widerruf bei Passwortwechsel, CSP | scrypt, nginx |
| 8 ◐ | ✔ Kommen/Gehen mit RFID-Ausweis (Kiosk, Terminal, App), Tagesübersicht mit Pausen nach ArbZG, Hinweisen, Feiertagen je Bundesland und Zeitkonto, Urlaub/Krankheit mit Freigabe, Urlaubskonto und Übertrag, Abwesenheiten auf Plantafel und Kalender, Spesen (Verpflegungspauschalen nach § 9 EStG mit Kürzung, Auslöse, Fahrten mit Privat-Pkw, Auslagen mit Beleg; Prüfung durch Projektleitung/Vorgesetzte; Monatsabrechnung als PDF) · Erinnerungen (nicht eingereichte Einträge an die Person, ungeprüfte an die Prüfenden) Dienstreisen (Verpflegung je Tag, Hotel mit Beleg/Pauschale/von der Firma gebucht, Bahn/Flug/Taxi/Mietwagen; Reise als Ganzes einreichen und prüfen) Auslandssätze (BMF 2026, 214 Länder/Städte, Reiseziel je Reise oder Tag) Reisekostenvorschuss (beantragen, prüfen, Auszahlung und Verrechnung über den LODAS-Export, Erinnerung an nicht abgerechnete) · offen: Auslandssätze mit amtlicher Anlage abgleichen | Anwesenheit (hr_attendance), Urlaub (hr_holidays), Spesen |
| 9 ◐ | ✔ Rechnungsausgang/-eingang, E-Rechnung (XRechnung/ZUGFeRD), DATEV-Export, Mahnwesen, Offene Posten mit Bankabgleich · ✔ Zahlungen an DATEV übergeben (Buchungsstapel mit Bankbuchungen, Skonto, Lieferantenzahlungen; jede Zahlung nur einmal) | Buchhaltung (Belegseite) |
| 10 ◐ | ✔ Monatsexport nach DATEV LODAS (Stunden, Abwesenheiten mit Ausfallschlüssel, Nachweis) Spesen je Lohnart (steuerfrei/steuerpflichtig getrennt) · ✔ Zuschläge (frei einstellbare Regeln: Zeitfenster, Wochentage, Feiertag, Datum → Lohnart), Überstundenauszahlung mit Freigabe, Kostenstellen am Projekt (Satzart 22), Lohnvorschau · ✔ Stammdaten-Übergabe (neue/geänderte Mitarbeiter als LODAS-Datei) · offen: Testimport beim Steuerbüro (Bearbeitungsschlüssel 02, Satzart 11 und 22 prüfen) | Payroll |

Empfehlung: Finanzbuchhaltung und Lohnabrechnung nicht selbst nachbauen, sondern sauber an DATEV übergeben (Stufen 9 und 10). Das erspart Zertifizierungs- und Haftungsfragen.

## Korrekturen aus der Logik-Prüfung

- **Mahnen:** Die nächste Mahnstufe ist erst nach `DUNNING_GAP_DAYS` Tagen (Standard 7, die Frist des vorigen Schreibens) möglich; vorher meldet Kraken das früheste Datum.
- **Leistungsbonus:** Die eigene Tagesleistung gibt eine andere Person frei (Datenbank-Regel); „Monat freigeben“ überspringt die eigenen Einträge.
- **Serviceverträge:** Die Preisanpassung läuft vor der Rechnungserstellung (gilt ab dem Stichtag), der Tageslauf wird nie doppelt gestartet, und ein Vertrag endet erst, wenn die letzte Rechnung (nachträgliche Abrechnung) erzeugt ist.
- **Bestellungen:** Kam die Ware vor „als bestellt markieren“, springt die Bestellung beim Markieren sofort auf „geliefert“.
- **Meine Tickets:** Dateien der Bearbeitenden (intern) sind für die anfragende Person nicht abrufbar.
- **XRechnung bei Lastschrift:** Rechnungen mit Zahlart Lastschrift nennen in der XML Zahlart 59 mit Mandatsreferenz, Gläubiger-ID und dem Konto des Kunden, nicht mehr die Überweisung auf das eigene Konto (das PDF sagte es schon so). Fehlen Gläubiger-ID oder Kundenkonto, steht ein Hinweis im Verlauf.
- **Inventur:** Der Abschluss bucht die Differenz zum Buchbestand **zum Zählzeitpunkt**. Wareneingänge und Entnahmen zwischen Zählen und Abschluss bleiben erhalten; bei nicht gezählten Positionen mit „mit 0 buchen“ und bei inzwischen entnommenem Bestand wird nie unter 0 gebucht.
