## Suche über alles und Dubletten

- **Suchfeld in der Menüleiste** (Strg+K oder `/`): Kunden, Rechnungen, Verträge, Aufgaben, Geräte … in einem Feld, Treffer je Bereich, Pfeiltasten und Enter. Es gelten Rechte, Unternehmen und Module wie in den Listen; Archiviertes und Nachschlagetabellen erscheinen nicht.
- **Tolerant:** Umlaute und Schreibweisen egal (Müller = Muller = Mueller, ß = ss), Tippfehler bei Namen werden gefunden (Schmitt → Schmidt). Nummern und Kürzel (RE-2026-0012, SV-00004) müssen genau passen. Dieselbe Suche gilt im Suchfeld jeder Liste.
- **PostgreSQL-Bordmittel:** `pg_trgm` und `unaccent`; je Tabelle ein GIN-Trigramm-Index auf die Suchfelder des Modells, den der Server beim Start anlegt oder ersetzt.
- **Dubletten-Hinweis** beim Anlegen von Kontakten und Leads: gleiche E-Mail, gleiche Telefonnummer (auch anders geschrieben: +49 231 … = 0231/…) oder ähnlicher Name. Nur ein Hinweis – speichern geht trotzdem. Bei Leads lässt sich ein gefundener Kontakt mit einem Klick übernehmen. Die Prüfung läuft beim Tippen; E-Mail, Telefonnummer und Name (Kontakte: Name, Leads: Firma und Ansprechpartner) haben dafür eigene Indizes, sie bleibt also auch bei vielen Kontakten schnell.

