#!/usr/bin/env python3
"""Erzeugt die Beispielabläufe (examples/*.json) der Kraken-Bausteine.
Ein Ablauf = ein Reiter mit Kommentar; alle nutzen den Server-Knoten „kraken-server“ (http://api:3000).
Aufruf: python3 tools/make-examples.py   (überschreibt nur die hier beschriebenen Dateien)"""
import json, os

OUT = os.path.join(os.path.dirname(__file__), '..', 'node-red-contrib-kraken', 'examples')
SERVER = {"id": "kraken-server", "type": "kraken-config", "name": "Kraken", "url": "http://api:3000"}

def flow(file, tab, label, info, nodes, disabled=False):
    out = [{"id": tab, "type": "tab", "label": label, "disabled": disabled, "info": info}]
    x, y = 160, 140
    for n in nodes:
        n.setdefault("z", tab)
        n.setdefault("x", x); n.setdefault("y", y)
        n.setdefault("wires", [[]] if n["type"] not in ("comment", "catch", "debug", "http response") or n["type"] == "catch" else [])
        if n["type"] in ("debug", "http response", "comment"): n["wires"] = []
        if "server" in n: n["server"] = "kraken-server"
        out.append(n)
        x += 210
    out.append(SERVER)
    with open(os.path.join(OUT, file + '.json'), 'w', encoding='utf-8') as f:
        json.dump(out, f, ensure_ascii=False, indent=1)
        f.write('\n')

def comment(id, name, info, x=330, y=60):
    return {"id": id, "type": "comment", "name": name, "info": info, "x": x, "y": y}

def inject(id, name, cron, wires):
    return {"id": id, "type": "inject", "name": name, "props": [{"p": "payload"}], "repeat": "", "crontab": cron, "once": False,
            "onceDelay": 0.1, "topic": "", "payload": "", "payloadType": "date", "wires": [wires]}

def event(id, name, model, wires, ops=("created", "updated"), stateTo="", field="", withRecord=True):
    n = {"id": id, "type": "kraken-event", "name": name, "server": "", "model": model, "stateTo": stateTo, "field": field,
         "withRecord": withRecord, "store": "", "wires": [wires]}
    for o in ("created", "updated", "deleted"): n["op_" + o] = o in ops
    return n

def get(id, name, model, filt, wires, limit=200, split=False, groupBy="", readable=True, mode="search", recordId=""):
    return {"id": id, "type": "kraken-get", "name": name, "server": "", "model": model, "mode": mode, "recordId": recordId, "filter": filt,
            "limit": limit, "split": split, "groupBy": groupBy, "readable": readable, "wires": [wires]}

def switch(id, name, prop, rules, wires):
    return {"id": id, "type": "switch", "name": name, "property": prop, "propertyType": "msg", "rules": rules, "checkall": "true",
            "repair": False, "outputs": len(rules), "wires": wires}

def template(id, name, text, wires, field="payload"):
    return {"id": id, "type": "template", "name": name, "field": field, "fieldType": "msg", "format": "handlebars", "syntax": "mustache",
            "template": text, "output": "str", "wires": [wires]}

def change(id, name, rules, wires):
    return {"id": id, "type": "change", "name": name, "rules": rules, "wires": [wires]}

def setr(p, to, tot="str"):
    return {"t": "set", "p": p, "pt": "msg", "to": to, "tot": tot}

def notify(id, name, title, text="", roles="", logins="", employees="", url="", wires=None, deputy=True):
    return {"id": id, "type": "kraken-notify", "name": name, "server": "", "roles": roles, "logins": logins, "employees": employees,
            "title": title, "text": text, "url": url, "deputy": deputy, "wires": [wires or []]}

def mail(id, name, subject, text, toContact=True, to="", attachPdf=True, model="", recordId="", wires=None):
    return {"id": id, "type": "kraken-mail", "name": name, "server": "", "model": model, "recordId": recordId, "toContact": toContact,
            "to": to, "subject": subject, "text": text, "attachPdf": attachPdf, "wires": [wires or []]}

def write(id, name, model, mode, wires, recordId=""):
    return {"id": id, "type": "kraken-write", "name": name, "server": "", "model": model, "mode": mode, "recordId": recordId, "wires": [wires]}

def action(id, name, model, act, wires, useDefaults=False, usePayload=False):
    return {"id": id, "type": "kraken-action", "name": name, "server": "", "model": model, "action": act, "recordId": "", "useDefaults": useDefaults,
            "usePayload": usePayload, "wires": [wires]}

def note(id, name, model, text, wires=None, recordId=""):
    return {"id": id, "type": "kraken-note", "name": name, "server": "", "model": model, "recordId": recordId, "text": text, "wires": [wires or []]}

def debug(id, name="Protokoll", x=None, y=None):
    n = {"id": id, "type": "debug", "name": name, "active": True, "tosidebar": True, "console": False, "tostatus": False,
         "complete": "true", "targetType": "full"}
    if x: n["x"] = x
    if y: n["y"] = y
    return n

GRUSS = "\n\nMit freundlichen Grüßen\n{{record._display.companyId}}"

# 1 ─ Bestellung an den Lieferanten (Odoo: Automatisierungsregel „automatische E-Mail an Lieferant“)
flow("Bestellung bestellt – E-Mail mit PDF an den Lieferanten", "tab-po-mail", "Bestellung an Lieferanten",
     "Sobald eine Bestellung als bestellt markiert ist, geht sie als PDF an die E-Mail-Adresse des Lieferanten. Antworten landen beim Unternehmen.",
     [comment("c-po", "Bestellt → Bestellung als PDF an den Lieferanten",
              "Ersetzt die Odoo-Regel „automatische E-Mail an Lieferant“. Text im Baustein „an den Lieferanten“ anpassen. "
              "Hat der Lieferant keine E-Mail-Adresse, steht der Fehler im Protokoll und die Bestellung bleibt unverändert."),
      event("e-po", "Bestellung bestellt", "purchase_order", ["m-po"], ops=("updated",), stateTo="sent"),
      mail("m-po", "an den Lieferanten", "Bestellung {{record.number}}",
           "Sehr geehrte Damen und Herren,\n\nanbei erhalten Sie unsere Bestellung {{record.number}}. "
           "Bitte bestätigen Sie uns Liefertermin und Preise kurz per Antwort auf diese E-Mail." + GRUSS,
           wires=["d-po"]),
      debug("d-po")])

# 2 ─ Erinnerung an den Lieferanten (Odoo: geplante Aktion „Einkaufserinnerung“)
flow("Liefertermin in 2 Tagen – Erinnerung an den Lieferanten", "tab-po-remind", "Erinnerung Liefertermin",
     "Werktags um 8 Uhr: Bestellungen, die übermorgen geliefert werden sollen, gehen als Erinnerung an den Lieferanten.",
     [comment("c-pr", "Werktags 8 Uhr: Liefertermin übermorgen → Erinnerung an den Lieferanten",
              "Ersetzt die Odoo-Aktion „Einkaufserinnerung“. Vorlauf im Filter ändern ({{heute+2}} = übermorgen)."),
      inject("i-pr", "werktags 8:00", "00 08 * * 1,2,3,4,5", ["g-pr"]),
      get("g-pr", "Lieferung übermorgen", "purchase_order", "f.state=sent&f.expectedDate={{heute+2}}", ["m-pr"], split=True, readable=False),
      mail("m-pr", "Erinnerung an den Lieferanten", "Erinnerung: Lieferung zu Bestellung {{payload.number}} am {{payload.expectedDate|datum}}",
           "Sehr geehrte Damen und Herren,\n\nwir erwarten die Lieferung zu unserer Bestellung {{payload.number}} "
           "am {{payload.expectedDate|datum}}. Bitte geben Sie uns kurz Bescheid, falls sich der Termin verschiebt."
           "\n\nMit freundlichen Grüßen\n{{payload._display.companyId}}", wires=["d-pr"]),
      debug("d-pr")])

# 3 ─ Überfällige Wareneingänge (Odoo: geplante Aktion „Offene Wareneingänge prüfen“)
flow("Überfällige Lieferungen – Hinweis an den Einkauf", "tab-po-late", "Überfällige Lieferungen",
     "Werktags um 9 Uhr: Bestellungen, deren Liefertermin vorbei ist und die noch nicht eingegangen sind, als Liste an den Einkauf.",
     [comment("c-pl", "Werktags 9 Uhr: überfällige Lieferungen → Einkauf",
              "Ersetzt die Odoo-Aktion „Offene Wareneingänge prüfen“. Rolle im letzten Baustein anpassen."),
      inject("i-pl", "werktags 9:00", "00 09 * * 1,2,3,4,5", ["g-pl"]),
      get("g-pl", "überfällige Bestellungen", "purchase_order", "f.state=sent&f.expectedDate__lt={{heute}}&sort=expectedDate", ["s-pl"]),
      switch("s-pl", "gibt es welche?", "total", [{"t": "gt", "v": "0", "vt": "num"}], [["t-pl"]]),
      template("t-pl", "Liste", "{{#payload}}- {{number}}  {{_display.partnerId}}, Liefertermin {{expectedDate}}\n{{/payload}}", ["n-pl"]),
      notify("n-pl", "an den Einkauf", "{{total}} Lieferung(en) überfällig", roles="Einkauf", url="/m/purchase_order?f.state=sent&view=calendar")])

# 4 ─ Website-Anfrage als Lead
flow("Website-Anfrage – als Lead anlegen", "tab-web-lead", "Website-Anfrage als Lead",
     "Das Kontaktformular der Website schickt seine Felder per POST an /prozesse/hook/anfrage. Daraus wird ein Lead mit Quelle „Website“.",
     [comment("c-wl", "Kontaktformular → Lead (Quelle Website)",
              "Formularfelder: name, firma, email, telefon, strasse, plz, ort, nachricht – Zuordnung im Baustein „Lead-Felder“. "
              "Das Feld „website“ bleibt im Formular unsichtbar und leer; ist es gefüllt, war es ein Roboter (keine Anlage). "
              "Adresse: https://<kraken>/prozesse/hook/anfrage (POST, Formular oder JSON)."),
      {"id": "h-wl", "type": "http in", "name": "POST /anfrage", "url": "/anfrage", "method": "post", "upload": False, "swaggerDoc": "", "wires": [["s-wl"]]},
      switch("s-wl", "kein Roboter?", "payload.website", [{"t": "empty"}, {"t": "null"}, {"t": "else"}], [["f-wl"], ["f-wl"], ["rb-wl"]]) | {"checkall": "false"},
      change("f-wl", "Anfrage merken", [setr("form", "payload", "msg")], ["g-wl"]),
      get("g-wl", "Quelle Website", "lead_source", "q=Website", ["l-wl"], limit=1, readable=False),
      change("l-wl", "Lead-Felder", [setr("payload",
             '{"customerType": form.firma ? "business" : "private", "contactName": form.name, "companyName": form.firma,'
             ' "email": form.email, "phone": form.telefon, "street": form.strasse, "zip": form.plz, "city": form.ort,'
             ' "description": form.nachricht, "sourceId": payload[0].id}', "jsonata")], ["w-wl"]),
      write("w-wl", "Lead anlegen", "lead", "create", ["r-wl"]),
      change("r-wl", "Antwort", [setr("payload", '{"ok": true, "nummer": payload.number}', "jsonata")], ["o-wl"]),
      {"id": "o-wl", "type": "http response", "name": "200", "statusCode": "200", "headers": {}},
      change("rb-wl", "Roboter: freundlich ablehnen", [setr("payload", '{"ok": true}', "json")], ["rbo-wl"]) | {"x": 580, "y": 300},
      {"id": "rbo-wl", "type": "http response", "name": "200", "statusCode": "200", "headers": {}, "x": 790, "y": 300},
      {"id": "x-wl", "type": "catch", "name": "Fehler", "scope": ["w-wl", "g-wl"], "uncaught": False, "x": 160, "y": 220, "wires": [["xr-wl"]]},
      change("xr-wl", "Fehlerantwort", [setr("payload", '{"ok": false, "fehler": error.message}', "jsonata"), setr("statusCode", "400", "num")], ["xo-wl"]) | {"x": 370, "y": 220},
      {"id": "xo-wl", "type": "http response", "name": "400", "statusCode": "", "headers": {}, "x": 560, "y": 220}])

# 5 ─ Vertrag endet → Lead für die Verlängerung
flow("Vertrag endet bald – Lead für ein Verlängerungsangebot", "tab-sc-renew", "Verlängerung anbieten",
     "Wenn Kraken an ein endgültiges Vertragsende erinnert (60 Tage vorher), legt der Ablauf einen Lead für ein Folgeangebot an – mit Kunde, Geschäftsbereich, Verantwortlichen und Jahresbetrag.",
     [comment("c-sr", "Erinnerung Vertragsende → Lead „Verlängerung …“",
              "Auslöser ist die Erinnerung aus dem Tageslauf der Serviceverträge. Wiedervorlage in 7 Tagen; im Vertrag steht ein Vermerk."),
      event("e-sr", "Erinnerung Vertragsende", "service_contract", ["s-sr"], ops=("updated",), field="endReminded"),
      switch("s-sr", "Erinnerung gesetzt?", "payload.data.endReminded", [{"t": "true"}], [["l-sr"]]),
      change("l-sr", "Lead-Felder", [setr("payload",
             '{"customerType": "business", "name": "Verlängerung " & record.number & " " & record.name, "partnerId": record.partnerId,'
             ' "businessAreaId": record.businessAreaId, "userId": record.userId, "expectedRevenue": record.amountPerYear,'
             ' "nextActionOn": "{{heute+7}}", "nextAction": "Verlängerungsangebot schicken",'
             ' "description": "Vertrag " & record.number & " endet am " & record.endDate & "."}', "jsonata"),
             setr("contract", "kraken", "msg")], ["w-sr"]),
      write("w-sr", "Lead anlegen", "lead", "create", ["k-sr"]),
      change("k-sr", "zurück zum Vertrag", [setr("lead", "payload", "msg"), setr("kraken", "contract", "msg")], ["n-sr"]),
      note("n-sr", "Vermerk am Vertrag", "", "Lead {{lead.number}} für ein Verlängerungsangebot angelegt.")])

# 6 ─ Abwesenheit → betroffene Einsätze
flow("Abwesenheit – betroffene Einsätze an die Disposition", "tab-leave-plan", "Abwesenheit und Einsätze",
     "Wird eine Abwesenheit genehmigt oder eine Krankmeldung eingetragen, bekommt die Disposition die Einsätze der Person in diesem Zeitraum zum Umplanen.",
     [comment("c-lp", "Abwesenheit genehmigt → eingeplante Einsätze an die Disposition",
              "Nennt keine Gründe (Krankheit o. Ä.), nur den Zeitraum. Rolle im letzten Baustein anpassen."),
      event("e-lp", "Abwesenheit genehmigt", "leave", ["g-lp"], stateTo="approved"),
      get("g-lp", "Einsätze im Zeitraum", "assignment", "f.employeeId={{record.employeeId}}&f.end__gt={{record.dateFrom}}&f.start__lt={{record.dateTo}}T23:59:59&sort=start", ["s-lp"]),
      switch("s-lp", "gibt es welche?", "total", [{"t": "gt", "v": "0", "vt": "num"}], [["t-lp"]]),
      template("t-lp", "Liste", "Bitte umplanen:\n\n{{#payload}}- {{start}}–{{end}}  {{label}} {{_display.projectId}}\n{{/payload}}", ["n-lp"]),
      notify("n-lp", "an die Disposition", "{{record._display.employeeId}} fehlt {{record.dateFrom|datum}}–{{record.dateTo|datum}}: {{total}} Einsatz/Einsätze betroffen",
             roles="Disposition", url="/m/assignment?f.employeeId={{record.employeeId}}")])

# 7 ─ Wochenplan an jede Person (Odoo: „Wöchentliche Monteureinsatz-Benachrichtigung“)
flow("Wochenplan – jede Person bekommt ihre Einsätze der nächsten Woche", "tab-week", "Wochenplan",
     "Freitags um 12 Uhr: Einsätze von Montag bis Sonntag der nächsten Woche, je Mitarbeiter als eine Nachricht an sein Benutzerkonto.",
     [comment("c-wk", "Freitag 12 Uhr: Einsätze nächste Woche → je Person eine Nachricht",
              "Ersetzt die Odoo-Aktion „Wöchentliche Monteureinsatz-Benachrichtigung“. Mitarbeiter ohne Benutzerkonto bekommen nichts."),
      inject("i-wk", "freitags 12:00", "00 12 * * 5", ["g-wk"]),
      get("g-wk", "Einsätze nächste Woche", "assignment", "f.start__gte={{heute+3}}&f.start__lt={{heute+10}}&sort=start", ["t-wk"], limit=1000, groupBy="employeeId"),
      template("t-wk", "Liste", "{{#payload}}- {{start}}–{{end}}  {{label}} {{_display.projectId}}{{#_display.vehicleId}} · Fahrzeug {{_display.vehicleId}}{{/_display.vehicleId}}\n{{/payload}}", ["n-wk"]),
      notify("n-wk", "an die Person", "Dein Wochenplan ab {{heute+3|datum}} ({{total}} Einsätze)", employees="{{group.value}}", url="/heute", deputy=False)])

# 8 ─ Vertragsrechnungen automatisch buchen und versenden (aus)
flow("Vertragsrechnungen automatisch buchen und versenden", "tab-sc-invoice", "Vertragsrechnungen versenden",
     "AUSGESCHALTET. Rechnungsentwürfe aus Serviceverträgen werden sofort gebucht und per E-Mail an den Kunden geschickt (Text wie im Dialog „Per E-Mail senden“).",
     [comment("c-si", "Rechnung aus Vertrag angelegt → buchen → per E-Mail senden",
              "Erst einschalten, wenn die Vertragsrechnungen eine Weile von Hand geprüft wurden. Der Dienstzugang braucht dafür zusätzlich "
              "„Rechnungen: Bearbeiten“ (Rolle in Kraken ergänzen). Reiter danach über „Ablauf aktivieren“ einschalten."),
      event("e-si", "Rechnung angelegt", "invoice", ["s-si"], ops=("created",)),
      switch("s-si", "aus einem Vertrag?", "record.serviceContractId", [{"t": "nnull"}], [["a-si"]]),
      action("a-si", "buchen", "invoice", "post", ["b-si"]),
      action("b-si", "per E-Mail senden", "invoice", "send", ["d-si"], useDefaults=True),
      debug("d-si")], disabled=True)
# 9 ─ Service-Formular der Website → Ticket
flow("Service-Formular – als Ticket anlegen", "tab-web-ticket", "Service-Formular als Ticket",
     "Das Service-/Störungsformular der Website schickt seine Felder per POST an /prozesse/hook/service. Daraus wird ein Ticket (Eingang „Webformular“).",
     [comment("c-wt", "Service-Formular → Ticket",
              "Formularfelder: name, email, telefon, betreff, nachricht, kategorie (optional, z. B. Störung). "
              "Das Feld „website“ bleibt unsichtbar und leer; ist es gefüllt, war es ein Roboter. Kunde ordnet Kraken nicht automatisch zu – "
              "das macht der Kundendienst im Ticket. Adresse: https://<kraken>/prozesse/hook/service (POST, Formular oder JSON)."),
      {"id": "h-wt", "type": "http in", "name": "POST /service", "url": "/service", "method": "post", "upload": False, "swaggerDoc": "", "wires": [["s-wt"]]},
      switch("s-wt", "kein Roboter?", "payload.website", [{"t": "empty"}, {"t": "null"}, {"t": "else"}], [["f-wt"], ["f-wt"], ["rb-wt"]]) | {"checkall": "false"},
      change("f-wt", "Anfrage merken", [setr("form", "payload", "msg")], ["g-wt"]),
      get("g-wt", "Kategorie suchen", "ticket_category", "q={{form.kategorie}}", ["l-wt"], limit=1, readable=False),
      change("l-wt", "Ticket-Felder", [setr("payload",
             '{"name": form.betreff ? form.betreff : "Anfrage über das Service-Formular", "contactName": form.name, "contactEmail": form.email,'
             ' "contactPhone": form.telefon, "description": form.nachricht, "channel": "web",'
             ' "categoryId": form.kategorie and $count(payload) = 1 ? payload[0].id : null}', "jsonata")], ["w-wt"]),
      write("w-wt", "Ticket anlegen", "ticket", "create", ["r-wt"]),
      change("r-wt", "Antwort", [setr("payload", '{"ok": true, "nummer": payload.number}', "jsonata")], ["o-wt"]),
      {"id": "o-wt", "type": "http response", "name": "200", "statusCode": "200", "headers": {}},
      change("rb-wt", "Roboter: freundlich ablehnen", [setr("payload", '{"ok": true}', "json")], ["rbo-wt"]) | {"x": 580, "y": 300},
      {"id": "rbo-wt", "type": "http response", "name": "200", "statusCode": "200", "headers": {}, "x": 790, "y": 300},
      {"id": "x-wt", "type": "catch", "name": "Fehler", "scope": ["w-wt", "g-wt"], "uncaught": False, "x": 160, "y": 220, "wires": [["xr-wt"]]},
      change("xr-wt", "Fehlerantwort", [setr("payload", '{"ok": false, "fehler": error.message}', "jsonata"), setr("statusCode", "400", "num")], ["xo-wt"]) | {"x": 370, "y": 220},
      {"id": "xo-wt", "type": "http response", "name": "400", "statusCode": "", "headers": {}, "x": 560, "y": 220}])

# 10 ─ Auftrag nicht erledigt → Disposition
flow("Auftrag nicht erledigt – Hinweis an die Disposition", "tab-wo-notdone", "Auftrag nicht erledigt",
     "Meldet ein Monteur einen Auftrag im Projekt als „nicht erledigt“, bekommt die Disposition sofort Kennung, Adresse und Grund.",
     [comment("c-wn", "Auftrag nicht erledigt → Hinweis an die Disposition",
              "Gilt für jede Leistungsart. Rolle im letzten Baustein anpassen; mit „Gelesen“ ist es für die Person erledigt. "
              "Der Auftrag selbst bleibt zugeteilt, die Disposition kann ihn umplanen."),
      event("e-wn", "Grund „nicht erledigt“ gesetzt", "work_order", ["n-wn"], ops=("updated",), field="notDoneReason"),
      notify("n-wn", "an die Disposition", "Nicht erledigt: {{record.reference}} – {{record.street}}, {{record.city}}",
             text="Grund: {{record.notDoneReason}}\nVersuch {{record.attempts}}\nDer Auftrag ist wieder offen und kann neu zugeteilt werden.",
             roles="Disposition", url="/auftraege?projectId={{record.projectId}}")])

# 11 ─ Neue Anfrage (Lead) → Vertrieb
flow("Neue Anfrage – Hinweis an den Vertrieb", "tab-lead-new", "Neue Anfrage",
     "Jede neue Anfrage (Lead) – egal ob von der Website, per Telefon oder von Hand angelegt – meldet sich beim Vertrieb mit Name, Ort und Quelle.",
     [comment("c-ln", "Lead angelegt → Hinweis an den Vertrieb",
              "Ergänzt den Ablauf „Website-Anfrage als Lead“. Rolle im Baustein anpassen oder einzelne Personen eintragen."),
      event("e-ln", "Lead angelegt", "lead", ["n-ln"], ops=("created",)),
      notify("n-ln", "an den Vertrieb", "Neue Anfrage {{record.number}}: {{record.name}}",
             text="{{record.city}} · Quelle: {{record._display.sourceId}}\n{{record.description}}", roles="Vertrieb", url="/m/lead/{{record.id}}")])

# 12 ─ Offene Aufträge je Projekt (montags)
flow("Offene Aufträge – wöchentliche Übersicht für die Disposition", "tab-wo-week", "Offene Aufträge je Projekt",
     "Montags um 7 Uhr: für jedes Projekt, in dem noch Aufträge offen oder zugeteilt sind, eine Nachricht mit der Zahl.",
     [comment("c-ww", "Montag 7 Uhr: offene Aufträge je Projekt → Disposition",
              "Nur Projekte mit Rest. Anzahl und Verteilung stehen unter Aufträge im Projekt; der Hinweis öffnet die Liste."),
      inject("i-ww", "montags 7:00", "00 07 * * 1", ["g-ww"]),
      get("g-ww", "offene und zugeteilte Aufträge", "work_order", "f.state=open,assigned", ["n-ww"], limit=5000, groupBy="projectId", readable=False),
      notify("n-ww", "an die Disposition", "{{group.label}}: {{total}} Aufträge offen", roles="Disposition", url="/auftraege?projectId={{group.value}}")])

# 13 ─ Zahlungserinnerung (aus)
flow("Rechnung überfällig – Zahlungserinnerung per E-Mail", "tab-dun", "Zahlungserinnerung",
     "AUSGESCHALTET. Werktags um 9 Uhr: Rechnungen, die seit mehr als 7 Tagen überfällig sind und noch nicht gemahnt wurden, bekommen die Zahlungserinnerung als PDF per E-Mail an die Rechnungsadresse des Kunden.",
     [comment("c-dn", "Werktags 9 Uhr: überfällig seit 7 Tagen → Zahlungserinnerung (Mahnstufe 1) per E-Mail",
              "Erst einschalten, wenn Mahntexte und Rechnungsadressen der Kunden stimmen – es gehen echte E-Mails an Kunden. "
              "Dieselbe Aktion wie der Knopf „Mahnen“ (Mahnstufe 1, Vermerk, PDF im Verlauf); weitere Stufen bleiben Handarbeit. "
              "Der Dienstzugang braucht dafür „Rechnungen: Bearbeiten“. Wartefrist im Filter ändern ({{heute-7}}). Danach Reiter über „Ablauf aktivieren“ einschalten."),
      inject("i-dn", "werktags 9:00", "00 09 * * 1,2,3,4,5", ["g-dn"]),
      get("g-dn", "überfällig, noch nicht gemahnt", "invoice", "f.state=posted&f.kind=invoice&f.dunningLevel=0&f.dueDate__lt={{heute-7}}&sort=dueDate", ["a-dn"], limit=200, split=True, readable=False),
      action("a-dn", "Zahlungserinnerung senden", "invoice", "dun", ["d-dn"], useDefaults=True, usePayload=False),
      debug("d-dn")], disabled=True)
print('Beispiele geschrieben:', OUT)
