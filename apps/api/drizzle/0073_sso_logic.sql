/* Anmeldung über Verzeichnisdienste: Pflichtangaben je Art, Gruppenzuordnung braucht Rolle oder Unternehmen */
ALTER TABLE auth_providers ADD CONSTRAINT auth_providers_kind_chk CHECK (kind IN ('oidc', 'ldap'));
--> statement-breakpoint
ALTER TABLE auth_providers ADD CONSTRAINT auth_providers_directory_chk CHECK (directory IN ('ad', 'openldap'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION auth_provider_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'oidc' THEN
    IF NEW.issuer IS NULL OR NEW.issuer !~ '^https?://' THEN
      RAISE EXCEPTION 'Bitte die Aussteller-Adresse (Issuer) angeben, z. B. https://login.microsoftonline.com/<Mandant>/v2.0' USING ERRCODE = 'KR400', HINT = 'issuer';
    END IF;
    IF NEW.issuer ~ '^http://' AND NEW.issuer !~ '^http://(localhost|127\.0\.0\.1)(:|/)' THEN
      RAISE EXCEPTION 'Nur https – unverschlüsselt geht nur zum Testen auf localhost' USING ERRCODE = 'KR400', HINT = 'issuer';
    END IF;
    IF NEW.client_id IS NULL THEN
      RAISE EXCEPTION 'Bitte die Client-ID (Anwendungs-ID) angeben' USING ERRCODE = 'KR400', HINT = 'clientId';
    END IF;
    IF position('openid' in NEW.scopes) = 0 THEN
      NEW.scopes := 'openid ' || NEW.scopes;
    END IF;
  ELSE
    IF NEW.url IS NULL OR NEW.url !~ '^ldaps?://' THEN
      RAISE EXCEPTION 'Bitte die Serveradresse angeben, z. B. ldaps://dc1.firma.local' USING ERRCODE = 'KR400', HINT = 'url';
    END IF;
    IF NEW.base_dn IS NULL THEN
      RAISE EXCEPTION 'Bitte angeben, wo gesucht wird (Basis-DN), z. B. DC=firma,DC=local' USING ERRCODE = 'KR400', HINT = 'baseDn';
    END IF;
    IF NEW.user_filter IS NOT NULL AND position('{{login}}' in NEW.user_filter) = 0 THEN
      RAISE EXCEPTION 'Der Suchfilter braucht den Platzhalter {{login}}' USING ERRCODE = 'KR400', HINT = 'userFilter';
    END IF;
  END IF;
  NEW.email_domains := nullif(lower(regexp_replace(coalesce(NEW.email_domains, ''), '[\s@]', '', 'g')), '');
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER auth_provider_guard BEFORE INSERT OR UPDATE ON auth_providers FOR EACH ROW EXECUTE FUNCTION auth_provider_guard();
--> statement-breakpoint
ALTER TABLE auth_group_roles ADD CONSTRAINT auth_group_roles_target_chk CHECK (role_id IS NOT NULL OR company_id IS NOT NULL);
