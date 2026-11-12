-- Auslandspauschalen (BMF-Schreiben vom 05.12.2025, gültig ab 01.01.2026). Länder ohne eigene Zeile: Satz von Luxemburg (so das BMF-Schreiben).
-- Die Zeilen sind aus einer Textfassung übernommen (Burundi und Chile fehlen darin) – bitte vor dem Einsatz mit der amtlichen Anlage abgleichen;
-- jährlich neu: neue Zeilen mit neuem „Gilt ab“ anlegen (Spesen › Auslandssätze).
CREATE OR REPLACE FUNCTION expense_country_at(p_id int, p_day date) RETURNS expense_countries LANGUAGE sql STABLE AS $$
  SELECT c.* FROM expense_countries c
  WHERE c.active AND c.name = (SELECT n.name FROM expense_countries n WHERE n.id = p_id) AND c.valid_from <= p_day
  ORDER BY c.valid_from DESC LIMIT 1
$$;
--> statement-breakpoint
INSERT INTO expense_countries (name, meal_24h, meal_8h, lodging) VALUES
  ('Ägypten', 50, 33, 112),
  ('Äthiopien', 44, 29, 159),
  ('Äquatorialguinea', 42, 28, 166),
  ('Albanien', 33, 22, 116),
  ('Algerien', 47, 32, 120),
  ('Andorra', 45, 30, 135),
  ('Angola', 40, 27, 368),
  ('Argentinien', 42, 28, 119),
  ('Armenien', 29, 20, 107),
  ('Aserbaidschan', 44, 29, 88),
  ('Australien', 74, 49, 186),
  ('Australien – Canberra', 57, 38, 173),
  ('Australien – Sydney', 57, 38, 173),
  ('Australien – im Übrigen', 48, 32, 153),
  ('Bahrain', 46, 31, 189),
  ('Bangladesch', 54, 36, 206),
  ('Barbados', 59, 40, 141),
  ('Belgien', 40, 27, 168),
  ('Benin', 27, 18, 176),
  ('Bhutan', 46, 31, 108),
  ('Bolivien', 32, 21, 109),
  ('Bosnien und Herzegowina', 40, 27, 105),
  ('Botsuana', 51, 34, 88),
  ('Brasilien', 69, 46, 140),
  ('Brasilien – Brasilia', 46, 31, 151),
  ('Brasilien – Rio de Janeiro', 46, 31, 88),
  ('Brasilien – Sao Paulo', 45, 30, 110),
  ('Brasilien – im Übrigen', 38, 25, 109),
  ('Brunei', 39, 26, 230),
  ('Bulgarien', 58, 39, 102),
  ('Burkina Faso', 44, 29, 154),
  ('China – Hongkong', 83, 56, 209),
  ('China – Peking', 57, 38, 184),
  ('China – Shanghai', 48, 32, 142),
  ('China – im Übrigen', 48, 32, 142),
  ('Costa Rica', 60, 40, 127),
  ('Côte d''Ivoire', 60, 40, 171),
  ('Dänemark', 75, 50, 183),
  ('Dominikanische Republik', 50, 33, 167),
  ('Dschibuti', 77, 52, 255),
  ('Ecuador', 27, 18, 103),
  ('El Salvador', 65, 44, 161),
  ('Eritrea', 46, 31, 78),
  ('Estland', 39, 26, 125),
  ('Fidschi', 32, 21, 183),
  ('Finnland', 54, 36, 171),
  ('Frankreich – Paris (inkl. Departments 77, 78, 91–95)', 58, 39, 159),
  ('Frankreich – im Übrigen', 53, 36, 105),
  ('Gabun', 64, 43, 263),
  ('Gambia', 40, 27, 161),
  ('Georgien', 45, 30, 87),
  ('Ghana', 46, 31, 203),
  ('Griechenland – Athen', 40, 27, 139),
  ('Griechenland – im Übrigen', 36, 24, 150),
  ('Guatemala', 46, 31, 124),
  ('Guinea', 59, 40, 140),
  ('Guinea-Bissau', 32, 21, 113),
  ('Honduras', 57, 38, 198),
  ('Indien – Bangalore', 42, 28, 155),
  ('Indien – Chennai', 22, 15, 80),
  ('Indien – Kalkutta', 32, 21, 167),
  ('Indien – Mumbai', 53, 36, 218),
  ('Indien – Neu Delhi', 46, 31, 211),
  ('Indien – im Übrigen', 22, 15, 80),
  ('Indonesien', 45, 30, 179),
  ('Iran', 33, 22, 196),
  ('Irland', 64, 43, 164),
  ('Island', 62, 41, 187),
  ('Israel', 59, 40, 268),
  ('Italien – Mailand', 42, 28, 191),
  ('Italien – Rom', 48, 32, 150),
  ('Italien – im Übrigen', 42, 28, 150),
  ('Jamaika', 39, 26, 171),
  ('Japan – Tokio', 50, 33, 285),
  ('Japan – Osaka', 33, 22, 141),
  ('Japan – im Übrigen', 33, 22, 141),
  ('Jordanien', 57, 38, 134),
  ('Kambodscha', 42, 28, 108),
  ('Kamerun', 56, 37, 275),
  ('Kanada – Ottawa', 62, 41, 214),
  ('Kanada – Toronto', 54, 36, 392),
  ('Kanada – Vancouver', 63, 42, 304),
  ('Kanada – im Übrigen', 54, 36, 214),
  ('Kap Verde', 38, 25, 90),
  ('Kasachstan', 33, 22, 108),
  ('Katar', 81, 54, 128),
  ('Kenia', 48, 32, 217),
  ('Kirgisistan', 35, 24, 80),
  ('Kolumbien', 34, 23, 123),
  ('Kongo, Republik', 53, 36, 215),
  ('Kongo, Demokratische Republik', 65, 44, 337),
  ('Korea, Republik', 39, 26, 130),
  ('Kosovo', 24, 16, 71),
  ('Kroatien', 46, 31, 191),
  ('Kuba', 51, 34, 170),
  ('Kuwait', 63, 42, 224),
  ('Laos', 35, 24, 71),
  ('Lesotho', 28, 19, 104),
  ('Lettland', 46, 31, 119),
  ('Libanon', 69, 46, 146),
  ('Liberia', 65, 44, 173),
  ('Liechtenstein', 57, 38, 234),
  ('Litauen', 48, 32, 124),
  ('Luxemburg', 63, 42, 139),
  ('Madagaskar', 33, 22, 116),
  ('Malawi', 41, 28, 109),
  ('Malaysia', 36, 24, 86),
  ('Malediven', 70, 47, 200),
  ('Mali', 42, 28, 141),
  ('Malta', 59, 40, 191),
  ('Marokko', 41, 28, 87),
  ('Marshall-Inseln', 45, 30, 112),
  ('Mauretanien', 35, 24, 86),
  ('Mauritius', 44, 29, 172),
  ('Mexiko', 40, 27, 337),
  ('Moldau, Republik', 26, 17, 73),
  ('Monaco', 52, 35, 187),
  ('Mongolei', 23, 16, 92),
  ('Montenegro', 32, 21, 85),
  ('Mosambik', 51, 34, 208),
  ('Myanmar', 23, 16, 103),
  ('Namibia', 28, 19, 146),
  ('Nepal', 33, 22, 125),
  ('Neuseeland', 58, 39, 148),
  ('Nicaragua', 46, 31, 105),
  ('Niederlande', 58, 39, 167),
  ('Niger', 42, 28, 131),
  ('Nigeria', 52, 35, 202),
  ('Nordmazedonien', 27, 18, 89),
  ('Norwegen', 75, 50, 139),
  ('Österreich', 50, 33, 117),
  ('Oman', 64, 43, 141),
  ('Pakistan', 41, 28, 199),
  ('Palau', 51, 34, 193),
  ('Panama', 41, 28, 82),
  ('Papua-Neuguinea', 59, 40, 159),
  ('Paraguay', 39, 26, 124),
  ('Peru', 52, 35, 128),
  ('Philippinen', 41, 28, 140),
  ('Polen – Breslau', 34, 23, 124),
  ('Polen – Warschau', 40, 27, 143),
  ('Polen – im Übrigen', 34, 23, 124),
  ('Portugal', 32, 21, 111),
  ('Ruanda', 44, 29, 117),
  ('Rumänien', 38, 25, 103),
  ('Russische Föderation – Moskau', 30, 20, 235),
  ('Russische Föderation – St. Petersburg', 28, 19, 133),
  ('Russische Föderation – im Übrigen', 28, 19, 133),
  ('Sambia', 38, 25, 105),
  ('Samoa', 39, 26, 105),
  ('San Marino', 34, 23, 79),
  ('São Tomé – Príncipe', 36, 24, 147),
  ('Saudi-Arabien – Djidda', 57, 38, 181),
  ('Saudi-Arabien – Riad', 56, 37, 186),
  ('Saudi-Arabien – im Übrigen', 56, 37, 181),
  ('Schweden', 66, 44, 140),
  ('Schweiz – Bern', 82, 55, 195),
  ('Schweiz – Genf', 70, 47, 197),
  ('Schweiz – im Übrigen', 70, 47, 195),
  ('Senegal', 48, 32, 160),
  ('Serbien', 27, 18, 97),
  ('Sierra Leone', 57, 38, 145),
  ('Simbabwe', 63, 42, 198),
  ('Singapur', 71, 48, 277),
  ('Slowakische Republik', 33, 22, 121),
  ('Slowenien', 38, 25, 126),
  ('Spanien – Barcelona', 34, 23, 144),
  ('Spanien – Kanarische Inseln', 36, 24, 103),
  ('Spanien – Madrid', 42, 28, 131),
  ('Spanien – Palma de Mallorca', 44, 29, 142),
  ('Spanien – im Übrigen', 34, 23, 103),
  ('Sri Lanka', 36, 24, 112),
  ('Südafrika – Kapstadt', 33, 22, 130),
  ('Südafrika – Johannesburg', 36, 24, 129),
  ('Südafrika – im Übrigen', 29, 20, 109),
  ('Südsudan', 51, 34, 159),
  ('Tadschikistan', 27, 18, 85),
  ('Taiwan', 51, 34, 174),
  ('Tansania', 44, 29, 97),
  ('Thailand', 36, 24, 114),
  ('Togo', 36, 24, 144),
  ('Tonga', 29, 20, 102),
  ('Trinidad und Tobago', 66, 44, 203),
  ('Tschad', 42, 28, 155),
  ('Tschechische Republik', 32, 21, 77),
  ('Türkei – Ankara', 32, 21, 110),
  ('Türkei – Izmir', 44, 29, 120),
  ('Türkei – im Übrigen', 24, 16, 107),
  ('Tunesien', 40, 27, 144),
  ('Turkmenistan', 28, 19, 135),
  ('Uganda', 45, 30, 207),
  ('Ukraine', 33, 22, 180),
  ('Ungarn', 32, 21, 85),
  ('Uruguay', 40, 27, 113),
  ('Usbekistan', 32, 21, 133),
  ('Vatikanstaat', 48, 32, 150),
  ('Venezuela', 51, 34, 178),
  ('Vereinigte Arabische Emirate', 81, 54, 169),
  ('USA – Atlanta', 77, 52, 182),
  ('USA – Boston', 63, 42, 333),
  ('USA – Chicago', 65, 44, 233),
  ('USA – Houston', 62, 41, 204),
  ('USA – Los Angeles', 64, 43, 262),
  ('USA – Miami', 65, 44, 256),
  ('USA – New York City', 66, 44, 308),
  ('USA – San Francisco', 59, 40, 327),
  ('USA – Washington, D.C.', 66, 44, 203),
  ('USA – im Übrigen', 59, 40, 182),
  ('Vereinigtes Königreich – London', 66, 44, 163),
  ('Vereinigtes Königreich – im Übrigen', 52, 35, 99),
  ('Vietnam', 36, 24, 111),
  ('Weißrussland', 21, 14, 148),
  ('Zentralafrikanische Republik', 53, 36, 210),
  ('Zypern', 42, 28, 125);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION expense_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  e employees;
  emp_user int;
  r expense_rates;
  rb expense_rates;
  recalc boolean;
  h numeric;
  cut numeric := 0;
  proj_user int;
  mgr_user int;
  today date := kraken_local_day(now());
  km text;
  ctry expense_countries;
  base numeric;
  fullrate numeric;
BEGIN
  SELECT * INTO e FROM employees WHERE id = NEW.employee_id;
  emp_user := e.user_id;
  NEW.company_id := e.company_id;

  IF TG_OP = 'UPDATE' THEN
    -- Nach der Übergabe an die Lohnabrechnung bleibt alles, wie es war
    IF OLD.exported_in IS NOT NULL THEN
      IF (to_jsonb(NEW) - 'updated_at' - 'updated_by') IS DISTINCT FROM (to_jsonb(OLD) - 'updated_at' - 'updated_by') THEN
        RAISE EXCEPTION 'Dieser Eintrag ist schon an die Lohnabrechnung übergeben und lässt sich nicht mehr ändern' USING ERRCODE = 'KR409';
      END IF;
      RETURN NEW;
    END IF;
    IF NEW.state <> OLD.state AND NOT (
         (OLD.state = 'draft' AND NEW.state IN ('submitted', 'cancelled'))
      OR (OLD.state = 'submitted' AND NEW.state IN ('approved', 'rejected', 'draft'))
      OR (OLD.state = 'rejected' AND NEW.state = 'draft')
      OR (OLD.state = 'approved' AND NEW.state = 'cancelled')) THEN
      RAISE EXCEPTION 'Dieser Statuswechsel ist nicht möglich' USING ERRCODE = 'KR409';
    END IF;
    IF OLD.state <> 'draft' AND
       (NEW.employee_id, NEW.kind, NEW.day, NEW.project_id, NEW.trip, NEW.time_from, NEW.time_to, NEW.breakfast, NEW.lunch, NEW.dinner,
        NEW.rate_id, NEW.quantity, NEW.from_place, NEW.to_place, NEW.category, NEW.merchant, NEW.receipt_amount, NEW.description, NEW.trip_id, NEW.paid_by, NEW.country_id)
       IS DISTINCT FROM
       (OLD.employee_id, OLD.kind, OLD.day, OLD.project_id, OLD.trip, OLD.time_from, OLD.time_to, OLD.breakfast, OLD.lunch, OLD.dinner,
        OLD.rate_id, OLD.quantity, OLD.from_place, OLD.to_place, OLD.category, OLD.merchant, OLD.receipt_amount, OLD.description, OLD.trip_id, OLD.paid_by, OLD.country_id) THEN
      RAISE EXCEPTION 'Nach dem Einreichen lässt sich der Eintrag nicht mehr ändern – bitte zurückziehen und dann ändern' USING ERRCODE = 'KR409';
    END IF;
    IF NEW.state IN ('approved', 'rejected') AND NEW.state <> OLD.state THEN
      IF NEW.decided_by IS NULL THEN
        RAISE EXCEPTION 'Wer entscheidet, fehlt' USING ERRCODE = 'KR400';
      END IF;
      IF emp_user IS NOT NULL AND NEW.decided_by = emp_user THEN
        RAISE EXCEPTION 'Eigene Spesen kann man nicht selbst genehmigen oder ablehnen' USING ERRCODE = 'KR409';
      END IF;
      NEW.decided_at := now();
    END IF;
    IF NEW.state = 'rejected' AND OLD.state <> 'rejected' AND coalesce(trim(NEW.reject_reason), '') = '' THEN
      RAISE EXCEPTION 'Bitte einen Grund für die Ablehnung angeben' USING ERRCODE = 'KR400', HINT = 'rejectReason';
    END IF;
    IF NEW.state = 'draft' AND OLD.state <> 'draft' THEN
      NEW.decided_by := NULL;
      NEW.decided_at := NULL;
    END IF;
    -- der Ablehnungsgrund bleibt beim Überarbeiten stehen und verschwindet mit dem erneuten Einreichen
    IF NEW.state = 'submitted' AND OLD.state <> 'submitted' THEN NEW.reject_reason := NULL; END IF;
    recalc := OLD.state = 'draft';
  ELSE
    IF NEW.state NOT IN ('draft', 'submitted') THEN NEW.state := 'draft'; END IF;
    NEW.decided_by := NULL;
    NEW.decided_at := NULL;
    NEW.reject_reason := NULL;
    NEW.exported_in := NULL;
    recalc := true;
  END IF;

  IF recalc THEN
    IF NEW.day > today THEN
      RAISE EXCEPTION 'Das Datum liegt in der Zukunft' USING ERRCODE = 'KR400', HINT = 'day';
    END IF;
    NEW.hours := NULL;
    IF NEW.trip_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM expense_trips t WHERE t.id = NEW.trip_id AND t.employee_id = NEW.employee_id AND t.active) THEN
      RAISE EXCEPTION 'Diese Dienstreise gehört nicht zu dieser Person' USING ERRCODE = 'KR400', HINT = 'tripId';
    END IF;
    IF NEW.kind NOT IN ('lodging') THEN NEW.paid_by := 'employee'; END IF;
    IF NEW.kind NOT IN ('meal', 'lodging_flat') THEN NEW.country_id := NULL; END IF;
    IF NEW.country_id IS NOT NULL THEN
      ctry := expense_country_at(NEW.country_id, NEW.day);
      IF ctry.id IS NULL THEN
        RAISE EXCEPTION 'Für dieses Reiseziel fehlt der Satz (Spesen › Auslandssätze)' USING ERRCODE = 'KR400', HINT = 'countryId';
      END IF;
    END IF;

    IF NEW.kind = 'meal' THEN
      IF NEW.trip IS NULL THEN
        RAISE EXCEPTION 'Bitte angeben, wie lange Sie unterwegs waren' USING ERRCODE = 'KR400', HINT = 'trip';
      END IF;
      IF EXISTS (SELECT 1 FROM leaves l WHERE l.employee_id = NEW.employee_id AND l.active AND l.state = 'approved'
                 AND l.day_part = 'full' AND NEW.day BETWEEN l.date_from AND l.date_to) THEN
        RAISE EXCEPTION 'An diesem Tag ist eine Abwesenheit (Urlaub, Krankheit …) eingetragen' USING ERRCODE = 'KR409', HINT = 'day';
      END IF;
      IF EXISTS (SELECT 1 FROM expenses x WHERE x.employee_id = NEW.employee_id AND x.day = NEW.day AND x.kind = 'meal' AND x.active
                 AND x.state IN ('draft', 'submitted', 'approved') AND x.id <> coalesce(NEW.id, 0)) THEN
        RAISE EXCEPTION 'Für diesen Tag gibt es schon eine Verpflegungspauschale' USING ERRCODE = 'KR409', HINT = 'day';
      END IF;
      IF NEW.trip = 'day' THEN
        IF NEW.time_from IS NULL OR NEW.time_to IS NULL THEN
          RAISE EXCEPTION 'Bitte Abfahrt und Rückkehr angeben' USING ERRCODE = 'KR400', HINT = 'timeFrom';
        END IF;
        IF NEW.time_from !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' OR NEW.time_to !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' THEN
          RAISE EXCEPTION 'Uhrzeit bitte als HH:MM angeben, z. B. 06:30' USING ERRCODE = 'KR400', HINT = 'timeFrom';
        END IF;
        h := extract(epoch FROM (NEW.time_to::time - NEW.time_from::time)) / 3600;
        IF h <= 0 THEN
          RAISE EXCEPTION 'Die Rückkehr liegt vor der Abfahrt (eintägig, bis 23:59 Uhr)' USING ERRCODE = 'KR400', HINT = 'timeTo';
        END IF;
        NEW.hours := round(h, 1);
        IF h <= 8 THEN
          RAISE EXCEPTION 'Bei höchstens 8 Stunden Abwesenheit gibt es keine Pauschale' USING ERRCODE = 'KR400', HINT = 'timeTo';
        END IF;
        r := expense_rate('meal_8h', NEW.day, NEW.company_id);
      ELSIF NEW.trip IN ('arrival', 'departure') THEN
        NEW.time_from := NULL; NEW.time_to := NULL;
        r := expense_rate('meal_travel', NEW.day, NEW.company_id);
      ELSIF NEW.trip = 'full' THEN
        NEW.time_from := NULL; NEW.time_to := NULL;
        r := expense_rate('meal_24h', NEW.day, NEW.company_id);
      ELSE
        RAISE EXCEPTION 'Unbekannte Art der Abwesenheit' USING ERRCODE = 'KR400', HINT = 'trip';
      END IF;
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Satz der Verpflegungspauschale (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      -- gestellte Mahlzeiten kürzen um 20 % (Frühstück) bzw. 40 % (Mittag, Abend) der 24-Stunden-Pauschale
      rb := expense_rate('meal_24h', NEW.day, NEW.company_id);
      IF ctry.id IS NOT NULL THEN
        -- Ausland: Satz des Reiseziels (An-/Abreisetag und mehr als 8 Std. = zweite Spalte); Kürzung von der 24-Stunden-Pauschale des Landes
        base := CASE WHEN NEW.trip = 'full' THEN ctry.meal_24h ELSE ctry.meal_8h END;
        fullrate := ctry.meal_24h;
      ELSE
        base := r.amount;
        fullrate := coalesce(rb.amount, r.amount);
      END IF;
      cut := (CASE WHEN NEW.breakfast THEN 0.2 ELSE 0 END + CASE WHEN NEW.lunch THEN 0.4 ELSE 0 END + CASE WHEN NEW.dinner THEN 0.4 ELSE 0 END) * fullrate;
      NEW.rate_id := r.id;
      NEW.quantity := 1;
      NEW.amount := greatest(round(base - cut, 2), 0);
      NEW.taxfree_amount := NEW.amount;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := 'Verpflegung ' || to_char(NEW.day, 'DD.MM.YYYY') || CASE NEW.trip WHEN 'arrival' THEN ' (Anreise)' WHEN 'departure' THEN ' (Abreise)' WHEN 'full' THEN ' (ganztägig)' ELSE '' END || CASE WHEN ctry.id IS NOT NULL THEN ' · ' || ctry.name ELSE '' END;

    ELSIF NEW.kind = 'tariff' THEN
      SELECT * INTO r FROM expense_rates WHERE id = NEW.rate_id;
      IF r.id IS NULL OR r.kind <> 'tariff' OR NOT r.active THEN
        RAISE EXCEPTION 'Bitte eine Auslöse wählen' USING ERRCODE = 'KR400', HINT = 'rateId';
      END IF;
      IF r.valid_from > NEW.day OR (r.company_id IS NOT NULL AND r.company_id <> NEW.company_id) THEN
        RAISE EXCEPTION 'Dieser Satz gilt an dem Tag nicht' USING ERRCODE = 'KR400', HINT = 'rateId';
      END IF;
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <= 0 OR NEW.quantity > 31 THEN
        RAISE EXCEPTION 'Anzahl bitte zwischen 0,01 und 31' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      NEW.amount := round(r.amount * NEW.quantity, 2);
      NEW.taxfree_amount := round(least(coalesce(r.taxfree_amount, r.amount), r.amount) * NEW.quantity, 2);
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := r.name || ' ' || to_char(NEW.day, 'DD.MM.YYYY');

    ELSIF NEW.kind = 'mileage' THEN
      r := expense_rate('mileage_car', NEW.day, NEW.company_id);
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Kilometersatz (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      IF NEW.quantity IS NULL OR NEW.quantity <= 0 OR NEW.quantity > 5000 THEN
        RAISE EXCEPTION 'Kilometer bitte zwischen 0,1 und 5000' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      IF coalesce(trim(NEW.from_place), '') = '' OR coalesce(trim(NEW.to_place), '') = '' THEN
        RAISE EXCEPTION 'Bitte Start und Ziel der Fahrt angeben' USING ERRCODE = 'KR400', HINT = 'fromPlace';
      END IF;
      NEW.rate_id := r.id;
      NEW.amount := round(NEW.quantity * r.amount, 2);
      NEW.taxfree_amount := round(NEW.quantity * least(coalesce(r.taxfree_amount, r.amount), r.amount), 2);
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      km := replace(trim(to_char(NEW.quantity, 'FM99990.0')), '.', ',');
      NEW.name := 'Fahrt ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || km || ' km)';

    ELSIF NEW.kind = 'receipt' THEN
      IF NEW.category IS NULL OR NEW.category NOT IN ('fuel', 'parking', 'material', 'purchase', 'train', 'flight', 'taxi', 'rental', 'other') THEN
        RAISE EXCEPTION 'Bitte angeben, wofür der Beleg ist' USING ERRCODE = 'KR400', HINT = 'category';
      END IF;
      IF NEW.receipt_amount IS NULL OR NEW.receipt_amount <= 0 OR NEW.receipt_amount > 50000 THEN
        RAISE EXCEPTION 'Betrag bitte größer als 0 und höchstens 50.000 €' USING ERRCODE = 'KR400', HINT = 'receiptAmount';
      END IF;
      r := expense_rate('receipt', NEW.day, NEW.company_id);
      NEW.rate_id := r.id;
      NEW.amount := NEW.receipt_amount;
      NEW.taxfree_amount := NEW.receipt_amount;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.quantity := NULL; NEW.from_place := NULL; NEW.to_place := NULL;
      NEW.name := 'Beleg ' || CASE NEW.category WHEN 'fuel' THEN 'Tanken' WHEN 'parking' THEN 'Parken/Maut' WHEN 'material' THEN 'Material/Werkzeug'
                                                 WHEN 'purchase' THEN 'Einkauf für die Firma' WHEN 'train' THEN 'Bahn' WHEN 'flight' THEN 'Flug' WHEN 'taxi' THEN 'Taxi/ÖPNV' WHEN 'rental' THEN 'Mietwagen' ELSE 'Sonstiges' END
                  || ' ' || replace(to_char(NEW.receipt_amount, 'FM999990.00'), '.', ',') || ' € ' || to_char(NEW.day, 'DD.MM.YYYY');
    ELSIF NEW.kind = 'lodging' THEN
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <> trunc(NEW.quantity) OR NEW.quantity < 1 OR NEW.quantity > 60 THEN
        RAISE EXCEPTION 'Anzahl der Nächte bitte zwischen 1 und 60' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      IF NEW.paid_by NOT IN ('employee', 'company') THEN
        RAISE EXCEPTION 'Bitte angeben, wer die Übernachtung bezahlt hat' USING ERRCODE = 'KR400', HINT = 'paidBy';
      END IF;
      IF NEW.paid_by = 'employee' THEN
        IF NEW.receipt_amount IS NULL OR NEW.receipt_amount <= 0 OR NEW.receipt_amount > 50000 THEN
          RAISE EXCEPTION 'Betrag der Hotelrechnung bitte größer als 0 und höchstens 50.000 €' USING ERRCODE = 'KR400', HINT = 'receiptAmount';
        END IF;
        NEW.amount := NEW.receipt_amount;
        NEW.taxfree_amount := NEW.receipt_amount;
      ELSE
        -- von der Firma gebucht (z. B. vom Einkauf): nichts zu erstatten, der Eintrag dokumentiert die Reise
        NEW.amount := 0;
        NEW.taxfree_amount := 0;
      END IF;
      r := expense_rate('receipt', NEW.day, NEW.company_id);
      NEW.rate_id := r.id;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL;
      NEW.name := 'Übernachtung ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || NEW.quantity::int || CASE WHEN NEW.quantity = 1 THEN ' Nacht' ELSE ' Nächte' END
                  || CASE WHEN NEW.paid_by = 'company' THEN ', von der Firma gebucht' ELSE '' END || ')';

    ELSIF NEW.kind = 'lodging_flat' THEN
      r := expense_rate('lodging_flat', NEW.day, NEW.company_id);
      IF r.id IS NULL THEN
        RAISE EXCEPTION 'Für diesen Tag fehlt der Satz der Übernachtungspauschale (Spesen › Sätze)' USING ERRCODE = 'KR400';
      END IF;
      NEW.quantity := coalesce(NEW.quantity, 1);
      IF NEW.quantity <> trunc(NEW.quantity) OR NEW.quantity < 1 OR NEW.quantity > 60 THEN
        RAISE EXCEPTION 'Anzahl der Nächte bitte zwischen 1 und 60' USING ERRCODE = 'KR400', HINT = 'quantity';
      END IF;
      NEW.rate_id := r.id;
      IF ctry.id IS NOT NULL THEN
        NEW.amount := round(ctry.lodging * NEW.quantity, 2);
        NEW.taxfree_amount := NEW.amount;
      ELSE
        NEW.amount := round(r.amount * NEW.quantity, 2);
        NEW.taxfree_amount := round(least(coalesce(r.taxfree_amount, r.amount), r.amount) * NEW.quantity, 2);
      END IF;
      NEW.trip := NULL; NEW.time_from := NULL; NEW.time_to := NULL; NEW.breakfast := false; NEW.lunch := false; NEW.dinner := false;
      NEW.from_place := NULL; NEW.to_place := NULL; NEW.category := NULL; NEW.merchant := NULL; NEW.receipt_amount := NULL;
      NEW.name := 'Übernachtungspauschale ' || to_char(NEW.day, 'DD.MM.YYYY') || ' (' || NEW.quantity::int || CASE WHEN NEW.quantity = 1 THEN ' Nacht' ELSE ' Nächte' END || ')' || CASE WHEN ctry.id IS NOT NULL THEN ' · ' || ctry.name ELSE '' END;
    ELSE
      RAISE EXCEPTION 'Unbekannte Art von Spesen' USING ERRCODE = 'KR400', HINT = 'kind';
    END IF;
  END IF;

  -- Einreichen: Beleg dabei? Wer prüft?
  IF NEW.state = 'submitted' AND (TG_OP = 'INSERT' OR OLD.state <> 'submitted') THEN
    IF (NEW.kind = 'receipt' OR (NEW.kind = 'lodging' AND NEW.paid_by = 'employee')) AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.model = 'expense' AND a.record_id = NEW.id) THEN
      IF NEW.kind = 'lodging' THEN
        RAISE EXCEPTION 'Bitte das Foto oder die Datei der Hotelrechnung anhängen' USING ERRCODE = 'KR400';
      END IF;
      RAISE EXCEPTION 'Bitte das Foto oder die Datei des Belegs anhängen' USING ERRCODE = 'KR400';
    END IF;
    SELECT pe.user_id INTO proj_user FROM projects p JOIN employees pe ON pe.id = p.manager_id WHERE p.id = NEW.project_id AND pe.active;
    SELECT m.user_id INTO mgr_user FROM employees m WHERE m.id = e.manager_id AND m.active;
    NEW.approver_id := (SELECT c FROM unnest(ARRAY[proj_user, e.leave_approver_id, mgr_user]) WITH ORDINALITY AS t(c, n)
                        WHERE c IS NOT NULL AND c IS DISTINCT FROM emp_user ORDER BY n LIMIT 1);
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
UPDATE roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || ARRAY['expense_country.read', 'expense_country.create', 'expense_country.write', 'expense_country.delete']) ORDER BY 1)
  WHERE 'expense.approve' = ANY (permissions) AND NOT ('*' = ANY (permissions));
