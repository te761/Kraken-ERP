# Security Policy

*Deutsch unten.*

## Reporting a vulnerability

Please **do not open a public issue** for security problems.

Report them privately through GitHub: **Security › Report a vulnerability** in this repository
(<https://github.com/te761/Kraken-ERP/security/advisories/new>).

Please include:

- the affected component (API, web app, Node-RED nodes, importer, Docker setup) and version or commit,
- steps to reproduce or a proof of concept,
- the impact you expect (e.g. data of another company or user readable, privilege escalation),
- whether the issue is already public.

Do not access, change or delete data that is not yours, and do not test against installations you do not operate.

## What to expect

This is a volunteer-maintained open-source project. Reports are handled on a **best-effort basis** – there is no
guaranteed response time, no bug bounty and no support contract. We aim to confirm a report within a few weeks, fix
confirmed issues on `main` and publish a security advisory once a fix is available. We are happy to credit reporters
unless they prefer otherwise.

## Supported versions

Only the current `main` branch receives security fixes. There are no maintained release branches.

## Scope

In scope: the code in this repository. Out of scope: your own deployment and its configuration (TLS, firewall,
backups, secrets in `.env`), third-party dependencies (please report those upstream), and findings that need
administrator access or physical access to the server.

## No warranty

Kraken is provided under the GNU AGPL-3.0 **without any warranty**; see [LICENSE](LICENSE), sections 15 and 16.
Operators are responsible for securing and updating their installations.

---

## Deutsch: Sicherheitslücken melden

Bitte **kein öffentliches Issue** anlegen, sondern vertraulich über GitHub melden: **Security › Report a vulnerability**
(<https://github.com/te761/Kraken-ERP/security/advisories/new>). Bitte Komponente, Version/Commit, Schritte zum
Nachvollziehen und die erwartete Auswirkung angeben. Keine fremden Daten ansehen, ändern oder löschen und nur eigene
Installationen testen.

Das Projekt wird ehrenamtlich gepflegt: Meldungen werden nach bestem Bemühen bearbeitet, ohne zugesagte Antwortzeit,
ohne Prämie und ohne Supportvertrag. Sicherheitskorrekturen gibt es nur für den aktuellen Stand von `main`. Für Betrieb,
Konfiguration und Aktualisierung einer Installation ist allein der Betreiber verantwortlich; Kraken wird ohne Gewähr
bereitgestellt (AGPL-3.0, §§ 15 und 16).
