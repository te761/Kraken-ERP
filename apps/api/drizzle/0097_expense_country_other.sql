-- Länder ohne eigene Zeile im BMF-Schreiben: Satz von Luxemburg (Übersee- und Außengebiete: Satz des Mutterlands – dafür das Mutterland wählen)
INSERT INTO expense_countries (name, meal_24h, meal_8h, lodging)
SELECT 'Sonstige Länder (Satz wie Luxemburg)', meal_24h, meal_8h, lodging FROM expense_countries WHERE name = 'Luxemburg' AND valid_from = '2026-01-01';
