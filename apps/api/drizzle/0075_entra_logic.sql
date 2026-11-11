/* Microsoft Entra ID: Mandant statt Aussteller, Graph-Scopes */
ALTER TABLE auth_providers ADD CONSTRAINT auth_providers_vendor_chk CHECK (vendor IN ('generic', 'entra'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION auth_provider_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind = 'oidc' AND NEW.vendor = 'entra' THEN
    -- Microsoft Entra ID: die Verzeichnis-ID genügt, der Aussteller ergibt sich daraus
    -- (nur die GUID: mit der Domain meldet Microsoft einen anderen Aussteller, als angefragt – die Prüfung schlüge fehl)
    IF NEW.tenant_id IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.issuer IS NULL) THEN
      NEW.tenant_id := btrim(NEW.tenant_id);
      NEW.tenant_id := lower(NEW.tenant_id);
      IF NEW.tenant_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
        RAISE EXCEPTION 'Bitte die Verzeichnis-ID (Mandanten-ID) als GUID angeben, z. B. 72f988bf-86f1-41af-91ab-2d7cd011db47 – steht im Entra Admin Center unter Übersicht' USING ERRCODE = 'KR400', HINT = 'tenantId';
      END IF;
      NEW.issuer := 'https://login.microsoftonline.com/' || NEW.tenant_id || '/v2.0';
    END IF;
    IF NEW.issuer IS NULL THEN
      RAISE EXCEPTION 'Bitte die Verzeichnis-ID (Mandanten-ID) angeben – steht im Entra Admin Center unter Übersicht' USING ERRCODE = 'KR400', HINT = 'tenantId';
    END IF;
    -- Graph: eigene Gruppen (User.Read), Gruppennamen (GroupMember.Read.All)
    IF position('user.read' in lower(NEW.scopes)) = 0 THEN NEW.scopes := NEW.scopes || ' User.Read'; END IF;
    IF NEW.graph_group_names AND position('groupmember.read.all' in lower(NEW.scopes)) = 0 THEN NEW.scopes := NEW.scopes || ' GroupMember.Read.All'; END IF;
  END IF;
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
