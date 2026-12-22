/* Ergebnis schreibender Anfragen je Anfragenummer (core/requestOnce.ts): Ging die Antwort im Funkloch verloren und schickt das Handy
   dieselbe Anfrage noch einmal, wird sie nicht ein zweites Mal ausgeführt. Wird nach 14 Tagen gelöscht. */
CREATE TABLE request_results (
  user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id varchar(64) NOT NULL,
  path varchar(300) NOT NULL,
  done boolean NOT NULL DEFAULT false,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, request_id)
);
--> statement-breakpoint
CREATE INDEX request_results_created_idx ON request_results (created_at);
