/**
 * Startvorlagen, übernommen aus den Odoo-Studio-Arbeitsblättern (Felder laut Odoo-Export).
 * Auswahlwerte standen nicht im Export; sie sind sinnvoll vorbelegt und lassen sich unter
 * Einstellungen › Formularvorlagen anpassen. Vorlagen werden nur angelegt, wenn ihr Kürzel noch fehlt.
 */
import type { FormField, FormSchema } from './schema';

type Opt = Partial<Omit<FormField, 'key' | 'label' | 'type'>>;
const f = (key: string, label: string, type: FormField['type'], opt: Opt = {}): FormField => ({ key, label, type, ...opt });
const sel = (key: string, label: string, options: string[], opt: Opt = {}) => f(key, label, 'select', { options, ...opt });
const check = (key: string, label: string, opt: Opt = {}) => f(key, label, 'check', opt);

const ZUSTAND = ['gut', 'mittel', 'schlecht'];
const JA_NEIN = ['Ja', 'Nein'];
const MANGEL = ['ohne Mangel', 'geringer Mangel', 'erheblicher Mangel', 'gefährlicher Mangel'];
const MANGEL_ISSUES = ['erheblicher Mangel', 'gefährlicher Mangel'];

/** Gasdruckregler – gemeinsam für Hausanschlusskontrolle und Netzbetreiber-Beleg */
const regler = (): FormSchema['sections'][number] => ({
  key: 'regler',
  title: 'Gasdruckregler',
  fields: [
    f('reglerHersteller', 'Hersteller Gasdruckregler', 'text'),
    f('reglerTyp', 'Typ Gasdruckregler', 'text'),
    f('reglerFabriknummer', 'Fabriknummer', 'text'),
    f('reglerBaujahr', 'Baujahr', 'int'),
    sel('reglerVerbindung', 'Verbindungsart Regler', ['Schraubverbindung', 'Flanschverbindung']),
    check('reglerAeusserer', 'Äußerer Zustand'),
    check('reglerDichtheit', 'Dichtheit Regler'),
    check('regelgeraet', 'Regelgerät'),
    check('regelverhalten', 'Regelverhalten (Arbeitsweise)'),
    check('stellgeraetSav', 'Stellgerät SAV'),
    f('messwertSoll', 'Messwert Soll', 'number', { unit: 'mbar' }),
    f('messung1', 'Messaufnahme Ist Pso – 1. Messung', 'number', { unit: 'mbar' }),
    f('messung2', 'Messaufnahme Ist Pso – 2. Messung', 'number', { unit: 'mbar' }),
    f('messung3', 'Messaufnahme Ist Pso – 3. Messung', 'number', { unit: 'mbar' }),
    check('fliessdruck', 'Fließdruck'),
    check('schliessdruck', 'Schließdruck'),
    check('obererAnsprechdruck', 'Oberer Ansprechdruck Pso (SAV)'),
    f('toleranz', 'Messwert Soll-Ist außerhalb der Toleranz', 'bool'),
    f('verteilungsleitung', 'Verteilungsleitung', 'number', { unit: 'l/h' }),
    f('verbrauchsleitung', 'Verbrauchsleitung', 'number', { unit: 'l/h' }),
  ],
});

const tausch = (): FormSchema['sections'][number] => ({
  key: 'tausch',
  title: 'Tausch oder Nachregelung',
  fields: [
    sel('tausch', 'Erfassung neuer Gasdruckregler', ['kein Tausch', 'Tausch', 'Nachregelung']),
    f('neuHersteller', 'Hersteller neuer Regler', 'text'),
    f('neuTyp', 'Typ neuer Regler', 'text'),
    f('neuFabriknummer', 'Fabriknummer neuer Regler', 'text'),
    f('neuBaujahr', 'Baujahr neuer Regler', 'int'),
    f('neuFliessdruck', 'Fließdruck bei Tausch o. Nachregelung', 'number', { unit: 'mbar' }),
    f('neuSchliessdruck', 'Schließdruck bei Tausch o. Nachregelung', 'number', { unit: 'mbar' }),
    f('neuAnsprechdruck', 'Oberer Ansprechdruck bei Tausch o. NR', 'number', { unit: 'mbar' }),
    f('neuRegelgeraetOk', 'Regelgerät in Ordnung', 'bool'),
    f('neuSavOk', 'SAV in Ordnung', 'bool'),
  ],
});

const maengel = (): FormSchema['sections'][number] => ({
  key: 'maengel',
  title: 'Mängel',
  fields: [
    sel('mangel', 'Mangel (TRGI)', MANGEL, { required: true, issueOptions: MANGEL_ISSUES }),
    f('gefahrInVerzug', 'Gefährdet oder Gefahr in Verzug', 'bool'),
    f('maengel', 'Festgestellte Mängel', 'textarea'),
    f('gebrauchsfaehigkeit', 'Grad der Gebrauchsfähigkeit gem. TRGI 2018 Ziff. 5.6.4.3.1', 'text'),
    f('behobenAm', 'Behoben am', 'date'),
    f('ausserBetrieb', 'Anlage außer Betrieb genommen am', 'datetime'),
  ],
});

export const START_TEMPLATES: { code: string; name: string; appliesTo: 'task' | 'vehicle'; sequence: number; description: string; schema: FormSchema }[] = [
  {
    code: 'hausanschlusskontrolle',
    name: 'Hausanschlusskontrolle',
    appliesTo: 'task',
    sequence: 10,
    description: 'Kontrolle des Gas-Hausanschlusses mit Druckregler, Messwerten und Mängeln (aus Odoo-Arbeitsblatt „Hausanschlusskontrolle“).',
    schema: {
      sections: [
        {
          key: 'anlage',
          title: 'Anlage und Kunde',
          fields: [
            f('datumAufnahme', 'Datum der Aufnahme', 'date', { required: true }),
            f('anschlussnehmer', 'Anschlussnehmer, Anschlussnutzer oder Bevollmächtigter', 'text'),
            f('strasse', 'Straße', 'text'),
            f('ort', 'Ort', 'text'),
            f('telefon', 'Telefon', 'text'),
            f('eqNa', 'EQ-NA', 'text'),
            f('ao', 'AO', 'text'),
            f('geraeteplatz', 'Geräteplatz', 'text'),
          ],
        },
        {
          key: 'zugang',
          title: 'Zugänglichkeit und Anfahrten',
          fields: [
            sel('zugaenglichkeit', 'Zugänglichkeit', ['zugänglich', 'eingeschränkt zugänglich', 'nicht zugänglich'], { required: true, issueOptions: ['nicht zugänglich'] }),
            sel('durchfuehrbarkeit', 'Durchführbarkeit der Arbeit', ['durchführbar', 'nicht durchführbar'], { required: true }),
            f('anfahrt1', '1. Anfahrt', 'date'),
            f('anfahrt2', '2. Anfahrt', 'date'),
            f('anfahrt3', '3. Anfahrt', 'date'),
            f('erschwert', 'Erschwerte Bedingungen', 'bool'),
          ],
        },
        {
          key: 'sicht',
          title: 'Sichtprüfung Hausanschluss',
          fields: [
            f('keineSichtkontrolle', 'Keine Sichtkontrolle möglich', 'bool'),
            check('sichtpruefung', 'Sichtprüfung', { required: true }),
            check('hauseinfuehrung', 'Hauseinführung'),
            check('ausziehsicherung', 'Ausziehsicherung Hauseinführung'),
            check('markierung', 'Markierung Anschlussstelle'),
            check('hae', 'Hauptabsperreinrichtung HAE'),
            check('dichtheitHalHae', 'Äußere Dichtheit der innenliegenden HAL und HAE'),
            check('potentialausgleich', 'Gasinnenleitung, Potentialausgleich angeschlossen'),
            check('kdn', 'KDN-Anlage gesamt'),
            check('armaturenKunde', 'Armaturen (Kunde)'),
            sel('verkehrssicherheit', 'Verkehrssicherheit', ['gegeben', 'nicht gegeben'], { issueOptions: ['nicht gegeben'] }),
            sel('innenleitung', 'Zustand der Innenleitung', ZUSTAND),
            sel('gesamtzustand', 'Subjektiver Gesamtzustand', ZUSTAND),
          ],
        },
        regler(),
        tausch(),
        maengel(),
        {
          key: 'abnahme',
          title: 'Fotos und Unterschriften',
          fields: [
            f('fotos', 'Fotos der Anlage', 'photo'),
            f('bemerkungen', 'Bemerkungen', 'textarea'),
            f('monteur', 'Monteur', 'text', { required: true }),
            f('unterschriftKunde', 'Unterschrift Anschlussnehmer / Bevollmächtigter', 'signature'),
            f('unterschriftMonteur', 'Unterschrift Monteur', 'signature', { required: true }),
          ],
        },
      ],
    },
  },
  {
    code: 'netzbetreiber-beleg',
    name: 'Gas-Netzanschluss-Beleg',
    appliesTo: 'task',
    sequence: 20,
    description: 'Beleg für den Netzbetreiber mit Leistungspositionen, Prüfungen und Unterschrift VNB (aus Odoo-Arbeitsblatt „Gas-Netzanschluss-Beleg“).',
    schema: {
      sections: [
        {
          key: 'beleg',
          title: 'Beleg',
          fields: [
            f('belegnummer', 'Belegnummer', 'text', { required: true, voucher: true }),
            f('serviceregion', 'Serviceregion', 'text'),
            f('endkunde', 'Endkunde', 'text'),
            f('strasse', 'Straße', 'text'),
            f('ort', 'Ort', 'text'),
            f('telefon', 'Telefon', 'text'),
            f('eqNa', 'EQ-NA', 'text'),
            f('datumAufnahme', 'Datum der Aufnahme', 'date', { required: true }),
            f('anfahrt1', '1. Anfahrt', 'date'),
            f('anfahrt2', '2. Anfahrt', 'date'),
            f('anfahrt3', '3. Anfahrt', 'date'),
          ],
        },
        {
          key: 'leistungen',
          title: 'Leistungen (Positionen des Netzbetreibers)',
          fields: [
            f('p99000010', '99000010 Hausanschlussprüfung', 'bool', { productCode: '99000010' }),
            f('p99000020', '99000020 Gasdruckregler DN 25 prüfen', 'bool', { productCode: '99000020' }),
            f('p99000030', '99000030 Gasdruckregelg. DN 40/50 prüfen', 'bool', { productCode: '99000030' }),
            f('p99000040', '99000040 Gasdruckreg. Schraubverb. DN 25', 'bool', { productCode: '99000040' }),
            f('p99000050', '99000050 Gasdruckr. Flanschverb. DN 25', 'bool', { productCode: '99000050' }),
            f('p99000060', '99000060 Gasdruckr. Flanschverb. DN 40/50', 'bool', { productCode: '99000060' }),
            f('p99000070', '99000070 Montage Blindfl./Stecksch./Stopf.', 'bool', { productCode: '99000070' }),
            f('p99000100', '99000100 Hauseinführung nachstreichen', 'bool', { productCode: '99000100' }),
            f('p99000110', '99000110 Ausziehsicherung anpassen', 'bool', { productCode: '99000110' }),
            f('p99000120', '99000120 Plakette ankleben', 'bool', { productCode: '99000120' }),
            f('p99000200', '99000200 Gasgerät in Betrieb nehmen', 'bool', { productCode: '99000200' }),
            f('p99000210', '99000210 Gebrauchsfähigkeitsprüfung 100 mbar', 'bool', { productCode: '99000210' }),
            f('p99000300', '99000300 Fehlfahrt', 'bool', { productCode: '99000300' }),
            f('p99100200', '99100200 Monteur NStd. mit PKW', 'bool', { productCode: '99100200' }),
          ],
        },
        {
          key: 'pruefung',
          title: 'Prüfung',
          fields: [
            sel('zugaenglichkeit', 'Zugänglichkeit', ['zugänglich', 'eingeschränkt zugänglich', 'nicht zugänglich'], { issueOptions: ['nicht zugänglich'] }),
            sel('durchfuehrbarkeit', 'Durchführbarkeit der Arbeit', ['durchführbar', 'nicht durchführbar']),
            check('sichtpruefung', 'Sichtprüfung'),
            check('hauseinfuehrung', 'Hauseinführung'),
            check('hae', 'Hauptabsperreinrichtung HAE'),
            check('dichtheitHalHae', 'Prüfung äußere Dichtheit HAL/HAE'),
            check('potentialausgleich', 'Gasinnenleitung, Potentialausgleich angeschlossen'),
            sel('innenleitung', 'Zustand der Innenleitung', ZUSTAND),
          ],
        },
        regler(),
        tausch(),
        maengel(),
        {
          key: 'abnahme',
          title: 'Unterschriften',
          fields: [
            f('fotos', 'Fotos', 'photo'),
            f('monteur', 'Monteur', 'text', { required: true }),
            f('unterschriftKunde', 'Anschlussnehmer / Anschlussnutzer oder Bevollmächtigter', 'signature'),
            f('unterschriftVnb', 'Unterschrift VNB', 'signature'),
          ],
        },
      ],
    },
  },
  {
    code: 'psa-pruefung',
    name: 'PSA-Prüfung',
    appliesTo: 'task',
    sequence: 30,
    description: 'Bestätigung der persönlichen Schutzausrüstung vor Arbeitsbeginn (aus Odoo-Arbeitsblatt „PSA-Prüfung“). Die Ausrüstungsliste bitte an eure Vorgaben anpassen.',
    schema: {
      sections: [
        {
          key: 'psa',
          title: 'Persönliche Schutzausrüstung',
          fields: [
            sel('arbeitenUnterSpannung', 'Arbeiten unter Spannung', JA_NEIN, { required: true }),
            f('informiert', 'Ich wurde über Arbeiten unter Spannung informiert', 'bool'),
            f('helm', 'Schutzhelm', 'bool'),
            f('brille', 'Schutzbrille / Gesichtsschutz', 'bool'),
            f('gehoerschutz', 'Gehörschutz', 'bool'),
            f('warnkleidung', 'Warnkleidung', 'bool'),
            f('schuhe', 'Sicherheitsschuhe', 'bool'),
            f('handschuhe', 'Schutzhandschuhe', 'bool'),
            f('psaVollstaendig', 'Ich trage vollständige PSA', 'bool', { required: true }),
          ],
        },
        {
          key: 'nachweis',
          title: 'Nachweis',
          fields: [f('foto', 'Foto der Gesamtanlage', 'photo'), f('bemerkungen', 'Bemerkungen', 'textarea'), f('unterschrift', 'Unterschrift', 'signature', { required: true })],
        },
      ],
    },
  },
  {
    code: 'lmra',
    name: 'Last Minute Risk Analysis',
    appliesTo: 'task',
    sequence: 40,
    description: 'Kurze Gefährdungsprüfung direkt vor Arbeitsbeginn (aus Odoo-Arbeitsblatt „Last minute risk analysis“, 8 Fragen). Die Fragetexte standen nicht im Export – bitte mit eurer LMRA-Vorlage abgleichen.',
    schema: {
      sections: [
        {
          key: 'fragen',
          title: 'Vor Arbeitsbeginn',
          fields: [
            sel('f1', 'Kenne ich meine Aufgabe und den Arbeitsablauf?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f2', 'Habe ich die nötige Qualifikation und Unterweisung?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f3', 'Sind die Gefährdungen erkannt (Verkehr, Leitungen, Graben, Gas/Strom)?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f4', 'Sind die Schutzmaßnahmen getroffen (Absperrung, Verbau, Freischaltung)?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f5', 'Ist die richtige PSA vorhanden und angelegt?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f6', 'Sind Werkzeuge, Geräte und Messgeräte geprüft und in Ordnung?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f7', 'Ist der Arbeitsplatz sicher zugänglich und aufgeräumt?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            sel('f8', 'Weiß jeder im Team, was im Notfall zu tun ist?', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
          ],
        },
        {
          key: 'ergebnis',
          title: 'Ergebnis',
          fields: [
            sel('ergebnis', 'Ergebnis', ['Arbeit kann beginnen', 'Erst nach Maßnahmen beginnen', 'STOP – Arbeit nicht beginnen'], {
              required: true,
              issueOptions: ['STOP – Arbeit nicht beginnen'],
            }),
            f('massnahmen', 'Getroffene Maßnahmen', 'textarea'),
            f('unterschrift', 'Unterschrift', 'signature', { required: true }),
          ],
        },
      ],
    },
  },
  {
    code: 'uebergabe-fahrzeug',
    name: 'Übergabeprotokoll Fahrzeug',
    appliesTo: 'vehicle',
    sequence: 50,
    description: 'Ausgabe und Rücknahme eines Fahrzeugs mit Zustand, Ausstattung und beiden Unterschriften (aus Odoo „Übergabeprotokoll“).',
    schema: {
      sections: [
        {
          key: 'vorgang',
          title: 'Übergabe',
          fields: [
            sel('vorgang', 'Vorgang', ['Ausgabe', 'Rücknahme'], { required: true }),
            f('datum', 'Datum der Übergabe', 'date', { required: true }),
            f('fahrer', 'Name des Fahrers', 'text', { required: true }),
            sel('fuehrerschein', 'Führerschein vorgelegt', JA_NEIN, { required: true, issueOptions: ['Nein'] }),
            f('fuehrerscheinNummer', 'Führerscheinnummer', 'text'),
            f('kilometerstand', 'Kilometerstand', 'int', { required: true, unit: 'km' }),
            sel('tank', 'Tankfüllung', ['voll', '3/4', '1/2', '1/4', 'Reserve']),
          ],
        },
        {
          key: 'zustand',
          title: 'Zustand',
          fields: [
            sel('aussen', 'Fahrzeug außen', ['gut', 'leichte Gebrauchsspuren', 'Schäden'], { issueOptions: ['Schäden'] }),
            sel('innenraum', 'Innenraum', ['sauber', 'verschmutzt', 'beschädigt'], { issueOptions: ['beschädigt'] }),
            sel('reifen', 'Reifen / Felgen', ['in Ordnung', 'verschlissen', 'beschädigt'], { issueOptions: ['verschlissen', 'beschädigt'] }),
            sel('beschaedigungen', 'Beschädigungen am Fahrzeug', ['keine', 'vorhanden'], { issueOptions: ['vorhanden'] }),
            f('erlaeuterungen', 'Erläuterungen zu Beschädigungen', 'textarea'),
            f('fotos', 'Fotos Fahrzeug', 'photo'),
          ],
        },
        {
          key: 'ausstattung',
          title: 'Ausstattung und Papiere',
          fields: [
            f('schluessel', 'Fahrzeugschlüssel (Anzahl)', 'int'),
            f('fahrzeugschein', 'Fahrzeugschein vorhanden', 'bool'),
            f('betriebsanleitung', 'Betriebsanleitung vorhanden', 'bool'),
            f('verbandskasten', 'Verbandskasten vorhanden', 'bool'),
            f('warndreieck', 'Warndreieck vorhanden', 'bool'),
            f('warnweste', 'Warnweste vorhanden', 'bool'),
            f('tankkarte', 'DKV-Kartennummer', 'text'),
            f('hu', 'HU / TÜV bis', 'date'),
            f('uvv', 'UVV-Prüfung bis', 'date'),
          ],
        },
        {
          key: 'unterschriften',
          title: 'Unterschriften',
          fields: [
            f('unterschriftUebergebender', 'Unterschrift des Übergebenden', 'signature', { required: true }),
            f('unterschriftUebernehmender', 'Unterschrift des Übernehmenden', 'signature', { required: true }),
          ],
        },
      ],
    },
  },
];
