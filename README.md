# Kraken

**Kraken** ist unser eigenes ERP als Ablösung für Odoo 18 – viele Arme, ein Kopf: Stammdaten, Projekte, Einsatzplanung, Außendienst und Faktura in einem System. Stand: Stufen 1–3 fertig, Außendienst (Stufe 4) und Faktura (Stufe 5) im ersten Ausbau. Alle Prozesse lassen sich im Prozess-Editor (Node-RED) ohne Programmierung anpassen.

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

## Dokumentation

**Betrieb und Einrichtung**
- [Betrieb: Sicherung, Wiederherstellung, Update, Prozess-Editor absichern](docs/betrieb.md)
- [Einrichtung: E-Mail-Eingang, Stempel-Kiosk, Benachrichtigungen, Anmeldung über AD/LDAP/Entra](docs/einrichtung.md)
- [Daten aus Odoo übernehmen](docs/odoo-import.md)

**Entwicklung**
- [Entwickeln, Aufbau, Modelle beschreiben](docs/entwicklung.md) · [Bibliotheken und Lizenzen](BIBLIOTHEKEN.md)
- [Branchenneutral: eigene Felder, Vorlagenpakete, Module](docs/module/branchenneutral.md)
- [Eigene Odoo-Module (Referenz)](docs/odoo-eigenmodule/README.md)

**Funktionen je Bereich**
- [Projekte, Aufgaben, Einsatzplanung](docs/module/projekte-einsatzplanung.md) · [Geschäftsbereiche, Projektvorlagen, Geräte](docs/module/geschaeftsbereiche-vorlagen.md)
- [Vertrieb](docs/module/vertrieb.md) · [Serviceverträge](docs/module/servicevertraege.md) · [SEPA-Lastschrift](docs/module/sepa-lastschrift.md)
- [Qualitätsmanagement](docs/module/qualitaetsmanagement.md) · [Schulungen (LMS)](docs/module/schulungen.md) · [Tickets](docs/module/tickets.md)
- [Suche und Dubletten](docs/module/suche-und-dubletten.md) · [Dashboards](docs/module/dashboards.md) · [Für alle Bereiche](docs/module/fuer-alle-bereiche.md)

**Planung**
- [Fahrplan zur Odoo-Ablösung und Korrekturen aus der Logik-Prüfung](docs/fahrplan.md)
