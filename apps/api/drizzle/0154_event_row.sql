/* Ereignis-Abruf: alte Ereignisdaten, die nicht mehr zur Tabelle passen, legen den Abruf nicht lahm

   Der Abruf (/api/events) prüft die Sichtbarkeit eines Ereignisses an seinen gespeicherten Daten, umgewandelt in den
   Zeilentyp der Tabelle. Ändert eine spätere Migration den Typ einer Spalte (Text zu Zahl, ein Wert eines Aufzählungstyps
   entfällt …), lassen sich ältere Ereignisse nicht mehr umwandeln – bisher scheiterte dann der ganze Abruf für alle, die
   dieses Modell sehen. kraken_event_row liefert für solche Daten keine Zeile: Dieses Ereignis bleibt verborgen (wie ein
   nicht sichtbares), alle anderen kommen weiter an. Kosten: etwa 1 µs je Ereignis. */
CREATE OR REPLACE FUNCTION kraken_event_row(proto anyelement, data jsonb) RETURNS SETOF anyelement
LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN NEXT jsonb_populate_record(proto, data);
EXCEPTION WHEN data_exception THEN
  RETURN;
END $$;
