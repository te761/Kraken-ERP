/**
 * Einstellungen › Anmeldedienste: Microsoft Entra ID / Keycloak / Authentik (OIDC) oder Active Directory / OpenLDAP.
 * Gruppen im Verzeichnis → Rollen und Unternehmen in Kraken.
 */
import { and, eq } from 'drizzle-orm';
import { authGroupRoles, authProviders } from '../db/schema';
import { defineModel } from '../core/model';
import { UserError } from '../core/errors';
import type { Tx } from '../db/client';
import { groupMatches, ldapAuthenticate, ldapTest, ldapTransportWarnings, oidcTest, syncEntraUsers, type Provider } from '../auth/sso';

const isOidc = { kind: 'oidc' };
const isLdap = { kind: 'ldap' };
const isEntra = { kind: 'oidc', vendor: 'entra' };
const isGenericOidc = { kind: 'oidc', vendor: 'generic' };

async function load(tx: Tx, id: number): Promise<Provider> {
  const [p] = await tx.select().from(authProviders).where(eq(authProviders.id, id));
  return p;
}

/**
 * Mehrere aktive LDAP-Dienste: jeder braucht „Nur diese E-Mail-Domains“, sonst ginge das Passwort einer Person auch an
 * Verzeichnisse, zu denen sie nicht gehört (Issue #12).
 */
async function needDomainsIfSeveral(row: Record<string, unknown>, tx: Tx) {
  if (row.kind !== 'ldap' || row.active === false) return;
  const others = await tx
    .select({ id: authProviders.id, name: authProviders.name, emailDomains: authProviders.emailDomains })
    .from(authProviders)
    .where(and(eq(authProviders.kind, 'ldap'), eq(authProviders.active, true)));
  const rest = others.filter((o) => o.id !== row.id);
  if (!rest.length) return;
  const empty = (v: unknown) => !String(v ?? '').trim();
  if (empty(row.emailDomains)) {
    throw new UserError('Bei mehreren LDAP-Diensten bitte je Dienst die E-Mail-Domains angeben – sonst bekäme jeder Dienst die Passwörter aller', 400, {
      emailDomains: 'Pflicht bei mehreren LDAP-Diensten',
    });
  }
  const missing = rest.filter((o) => empty(o.emailDomains));
  if (missing.length) {
    throw new UserError(`Zuerst bei ${missing.map((o) => `„${o.name}“`).join(', ')} die E-Mail-Domains eintragen – bei mehreren LDAP-Diensten braucht jeder seine Domains`, 400, {
      emailDomains: 'Andere Dienste ohne Domains',
    });
  }
}

export const authProviderModel = defineModel({
  name: 'auth_provider',
  label: 'Anmeldedienst',
  labelPlural: 'Anmeldedienste',
  app: 'Einstellungen',
  icon: 'id-card',
  table: authProviders,
  displayField: 'name',
  order: 'sequence',
  groups: [
    { key: 'main', label: 'Dienst' },
    { key: 'oidc', label: 'OpenID Connect (Microsoft Entra ID, Keycloak, Authentik, Google …)' },
    { key: 'ldap', label: 'LDAP (Active Directory, OpenLDAP)' },
    { key: 'users', label: 'Benutzer und Rechte' },
    { key: 'test', label: 'Letzter Test' },
  ],
  fields: {
    name: { label: 'Name', type: 'char', required: true, maxLength: 100, list: true, search: true, group: 'main', help: 'z. B. Microsoft, Firmen-AD' },
    kind: {
      label: 'Art',
      type: 'selection',
      required: true,
      list: true,
      options: [
        ['oidc', 'OpenID Connect (Schaltfläche, Weiterleitung)'],
        ['ldap', 'LDAP / Active Directory (Windows-Anmeldename und Passwort)'],
      ],
      group: 'main',
    },
    buttonLabel: { label: 'Text der Schaltfläche', type: 'char', maxLength: 100, group: 'main', showIf: isOidc, help: 'Leer = „Mit <Name> anmelden“' },
    sequence: { label: 'Reihenfolge', type: 'int', group: 'main' },

    vendor: {
      label: 'Anbieter',
      type: 'selection',
      options: [
        ['entra', 'Microsoft Entra ID (Microsoft 365)'],
        ['generic', 'Anderer (Keycloak, Authentik, Google …)'],
      ],
      group: 'oidc',
      showIf: isOidc,
    },
    tenantId: {
      label: 'Verzeichnis-ID (Mandant)',
      type: 'char',
      maxLength: 100,
      group: 'oidc',
      showIf: isEntra,
      help: 'Entra Admin Center › Übersicht › Mandanten-ID. Den Aussteller setzt Kraken daraus',
    },
    issuer: { label: 'Aussteller (Issuer)', type: 'char', maxLength: 300, group: 'oidc', showIf: isOidc, help: 'Bei Microsoft automatisch. Keycloak: https://sso.firma.de/realms/<Realm>' },
    clientId: { label: 'Client-ID (Anwendungs-ID)', type: 'char', maxLength: 200, group: 'oidc', showIf: isOidc },
    clientSecret: { label: 'Client-Geheimnis', type: 'secret', hashColumn: 'clientSecretEnc', group: 'oidc', showIf: isOidc, help: 'Wird verschlüsselt gespeichert und nie wieder angezeigt – leer lassen, um es nicht zu ändern' },
    scopes: { label: 'Scopes', type: 'char', maxLength: 300, group: 'oidc', showIf: isOidc },
    groupsClaim: { label: 'Gruppen im Token (Claim)', type: 'char', maxLength: 100, group: 'oidc', showIf: isGenericOidc, help: 'Keycloak/Authentik: „groups“ mit Mapper' },
    graphGroupNames: {
      label: 'Gruppen mit Namen zuordnen',
      type: 'bool',
      group: 'oidc',
      showIf: isEntra,
      help: 'Liest die Gruppen bei der Anmeldung über Microsoft Graph – dann reicht unten der Gruppenname statt der Objekt-ID. Braucht die delegierte Berechtigung GroupMember.Read.All (Administratorzustimmung). Ohne: Gruppen-IDs aus dem Token (Gruppenansprüche einschalten); bei mehr als 200 Gruppen holt Kraken sie über Graph (User.Read)',
    },
    syncUsers: {
      label: 'Täglich abgleichen (Austritte sperren)',
      type: 'bool',
      group: 'oidc',
      showIf: isEntra,
      help: 'Wer in Entra deaktiviert oder gelöscht ist, wird in Kraken gesperrt. Braucht die Anwendungsberechtigung User.Read.All (Administratorzustimmung)',
    },
    singleLogout: { label: 'Beim Abmelden auch bei Microsoft abmelden', type: 'bool', group: 'oidc', showIf: isOidc, help: 'Sinnvoll an geteilten Geräten; meldet auch von Outlook & Co. im Browser ab' },

    directory: { label: 'Verzeichnis', type: 'selection', options: [['ad', 'Active Directory'], ['openldap', 'OpenLDAP / anderes']], group: 'ldap', showIf: isLdap },
    url: { label: 'Server', type: 'char', maxLength: 300, group: 'ldap', showIf: isLdap, help: 'ldaps://dc1.firma.local (verschlüsselt, Port 636) – oder ldap://… mit STARTTLS' },
    startTls: { label: 'STARTTLS', type: 'bool', group: 'ldap', showIf: isLdap },
    tlsVerify: { label: 'Zertifikat prüfen', type: 'bool', group: 'ldap', showIf: isLdap, help: 'Nur zum Testen ausschalten' },
    bindDn: { label: 'Dienstkonto', type: 'char', maxLength: 300, group: 'ldap', showIf: isLdap, help: 'z. B. CN=svc-kraken,OU=Dienste,DC=firma,DC=local oder svc-kraken@firma.local – braucht nur Leserechte' },
    bindPassword: { label: 'Passwort des Dienstkontos', type: 'secret', hashColumn: 'bindPasswordEnc', group: 'ldap', showIf: isLdap, help: 'Verschlüsselt gespeichert – leer lassen, um es nicht zu ändern' },
    baseDn: { label: 'Suchen unter (Basis-DN)', type: 'char', maxLength: 300, group: 'ldap', showIf: isLdap, help: 'z. B. OU=Mitarbeiter,DC=firma,DC=local' },
    userFilter: {
      label: 'Suchfilter',
      type: 'char',
      maxLength: 500,
      group: 'ldap',
      showIf: isLdap,
      help: 'Leer = Vorgabe (AD: Windows-Anmeldename, UPN oder E-Mail, gesperrte Konten ausgenommen). Platzhalter {{login}}',
    },
    nestedGroups: { label: 'Verschachtelte Gruppen (AD)', type: 'bool', group: 'ldap', showIf: isLdap },

    createUsers: { label: 'Benutzer bei der ersten Anmeldung anlegen', type: 'bool', group: 'users', help: 'Sonst nur, wer schon einen Kraken-Benutzer hat (gleiche E-Mail)' },
    requireGroup: { label: 'Nur Mitglieder zugeordneter Gruppen', type: 'bool', group: 'users', help: 'Wer in keiner der Gruppen unten ist, kommt nicht hinein' },
    syncRoles: { label: 'Rollen bei jeder Anmeldung aus den Gruppen setzen', type: 'bool', group: 'users', help: 'Von Hand vergebene Rollen werden dabei ersetzt' },
    companyId: { label: 'Unternehmen für neue Benutzer', type: 'many2one', relation: 'company', group: 'users' },
    emailDomains: { label: 'Nur diese E-Mail-Domains', type: 'char', maxLength: 300, group: 'users', help: 'z. B. firma.de, firma-service.de – leer = alle' },
    groupRoleIds: { label: 'Gruppen → Rollen', type: 'one2many', relation: 'auth_group_role', inverse: 'providerId', group: 'users' },

    lastTestAt: { label: 'Getestet am', type: 'datetime', readonly: true, list: true, group: 'test' },
    lastTestResult: { label: 'Ergebnis', type: 'text', readonly: true, group: 'test' },
    lastSyncAt: { label: 'Letzter Abgleich', type: 'datetime', readonly: true, group: 'test', showIf: isEntra },
    lastSyncResult: { label: 'Ergebnis des Abgleichs', type: 'text', readonly: true, group: 'test', showIf: isEntra },
  },
  hooks: {
    async beforeCreate(data, ctx) {
      if (data.kind === 'ldap' && data.userFilter === '') data.userFilter = null;
      await needDomainsIfSeveral({ ...data, id: null }, ctx.tx);
    },
    async beforeWrite(data, old, ctx) {
      await needDomainsIfSeveral({ ...old, ...data }, ctx.tx);
    },
  },
  actions: [
    {
      key: 'test',
      label: 'Verbindung testen',
      primary: true,
      async run(record, _input, ctx) {
        const p = await load(ctx.tx, record.id as number);
        let result: string;
        try {
          result = p.kind === 'oidc' ? await oidcTest(p) : await ldapTest(p);
        } catch (e) {
          result = `Fehler: ${(e as Error).message}`;
        }
        if (p.kind === 'ldap' && !result.startsWith('Fehler')) {
          const warn = ldapTransportWarnings(p);
          if (warn.length) result = `${result}. Achtung: ${warn.join('; ')}`;
        }
        await ctx.set({ lastTestAt: new Date(), lastTestResult: result });
        if (result.startsWith('Fehler')) throw new UserError(result, 400);
        return result;
      },
    },
    {
      key: 'sync',
      label: 'Benutzer jetzt abgleichen',
      visibleIf: { kind: 'oidc', vendor: 'entra' },
      async run(record, _input, ctx) {
        return syncEntraUsers(await load(ctx.tx, record.id as number), ctx.tx);
      },
    },
    {
      key: 'try_login',
      label: 'Anmeldung ausprobieren',
      visibleIf: { kind: 'ldap' },
      input: {
        login: { label: 'Anmeldename', type: 'char', required: true, maxLength: 200 },
        password: { label: 'Passwort', type: 'secret', help: 'Wird nicht gespeichert' },
      },
      async run(record, input, ctx) {
        const p = await load(ctx.tx, record.id as number);
        if (!input.password) return await ldapTest(p, String(input.login));
        const id = await ldapAuthenticate(p, String(input.login), String(input.password)).catch((e: Error) => {
          throw new UserError(`Fehler: ${e.message}`, 400);
        });
        if (!id) throw new UserError('Anmeldename unbekannt oder Passwort falsch', 400);
        const maps = await ctx.tx.select().from(authGroupRoles).where(eq(authGroupRoles.providerId, p.id));
        const hit = maps.filter((m) => groupMatches(m.group, id.groups)).map((m) => m.group);
        return `Anmeldung klappt: ${id.name ?? id.login} <${id.email ?? 'ohne E-Mail'}>, ${id.groups.length} Gruppen; passende Zuordnungen: ${hit.join(', ') || 'keine'}`;
      },
    },
  ],
});

export const authGroupRoleModel = defineModel({
  name: 'auth_group_role',
  label: 'Gruppenzuordnung',
  labelPlural: 'Gruppenzuordnungen',
  app: 'Einstellungen',
  icon: 'users',
  table: authGroupRoles,
  displayField: 'group',
  hideInMenu: true,
  fields: {
    providerId: { label: 'Anmeldedienst', type: 'many2one', relation: 'auth_provider', required: true, list: true },
    group: {
      label: 'Gruppe im Verzeichnis',
      type: 'char',
      required: true,
      maxLength: 500,
      list: true,
      help: 'AD: Gruppenname (CN) oder ganzer DN. Microsoft Entra: Gruppen-ID (Objekt-ID). „*“ = alle, die sich anmelden',
    },
    roleId: { label: 'Rolle in Kraken', type: 'many2one', relation: 'role', list: true },
    companyId: { label: 'Unternehmen', type: 'many2one', relation: 'company', list: true, help: 'Optional: Zugriff auf dieses Unternehmen' },
  },
});
