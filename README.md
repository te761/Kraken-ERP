# Kraken

**Kraken** ist ein ERP für Handwerks- und Netzbaubetriebe – viele Arme, ein Kopf: Stammdaten, Projekte, Einsatzplanung, Außendienst und Faktura in einem System. Daten aus Odoo lassen sich übernehmen. Alle Prozesse lassen sich im Prozess-Editor (Node-RED) ohne Programmierung anpassen.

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

**Funktionen je Bereich**
- [Projekte, Aufgaben, Einsatzplanung](docs/module/projekte-einsatzplanung.md) · [Geschäftsbereiche, Projektvorlagen, Geräte](docs/module/geschaeftsbereiche-vorlagen.md)
- [Vertrieb](docs/module/vertrieb.md) · [Serviceverträge](docs/module/servicevertraege.md) · [SEPA-Lastschrift](docs/module/sepa-lastschrift.md)
- [Qualitätsmanagement](docs/module/qualitaetsmanagement.md) · [Schulungen (LMS)](docs/module/schulungen.md) · [Tickets](docs/module/tickets.md)
- [Suche und Dubletten](docs/module/suche-und-dubletten.md) · [Dashboards](docs/module/dashboards.md) · [Für alle Bereiche](docs/module/fuer-alle-bereiche.md)

**Hinweise**
- [Korrekturen aus der Logik-Prüfung](docs/logik-pruefung.md)

## Lizenz und Haftung

Kraken ist freie Software unter der **GNU Affero General Public License v3.0** ([LICENSE](LICENSE)). Wer Kraken verändert und anderen über ein Netzwerk zur Verfügung stellt, muss ihnen den Quelltext seiner Fassung anbieten (AGPL § 13).

**Ohne Gewähr und ohne Haftung:** Kraken wird so bereitgestellt, wie es ist, ohne jede ausdrückliche oder stillschweigende Gewährleistung – insbesondere nicht für Marktgängigkeit, Eignung für einen bestimmten Zweck, Richtigkeit von Berechnungen (z. B. Rechnungen, Steuern, Lohn- und Zeitdaten) oder Rechtskonformität (z. B. GoBD, DSGVO, Arbeitszeitrecht). Die Autoren und Mitwirkenden haften nicht für Schäden aus der Nutzung oder der Unmöglichkeit der Nutzung, soweit gesetzlich zulässig (AGPL §§ 15, 16). Betrieb, Datensicherung, Prüfung der Ergebnisse und die Einhaltung gesetzlicher Pflichten liegen allein beim Betreiber.

Sicherheitslücken bitte nicht öffentlich melden, sondern wie in [SECURITY.md](SECURITY.md) beschrieben.
