import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { config } from './config';
import { limitAnonymousBodies } from './auth/bodyLimit';
import { guardScormUpload } from './lms/uploadGuard';
import { parseQuery } from './core/query';
import { runMigrations } from './db/client';
import { seed } from './db/seed';
import { rebaseEvents } from './events/rebase';
import { registerAllModels } from './models';
import { listenCustomFields, loadCustomizing } from './core/customFields';
import { listenModules, loadModules } from './core/modules';
import { startInbox } from './inbox/intake';
import { startSmtp } from './inbox/smtp';
import { stopOcr } from './inbox/reader';
import { startAttendanceJobs } from './attendance/jobs';
import { startMailer } from './notify/mailer';
import { resumeSheets } from './billing/sheets';
import { errText } from './core/logsafe';
import { AutomationService } from './automation/engine';

async function bootstrap() {
  const log = new Logger('Kraken');
  registerAllModels();
  if (config.migrateOnStart) {
    await runMigrations();
    await seed();
    log.log('Datenbank aktuell');
  }
  const moved = await rebaseEvents();
  if (moved !== null) log.log(`Datenbank stammt von einem anderen Server: ${moved} Ereignisse und der Lesestand der Automatisierungen angepasst`);
  await loadCustomizing();
  listenCustomFields();
  await loadModules();
  listenModules();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn', 'log'] });
  // Fotos und Unterschriften kommen als Base64 – größere Anfragen erlauben, aber nur mit Anmeldung (sonst z. B. 25 MB an /auth/login)
  app.use(limitAnonymousBodies());
  // SCORM-Upload: Recht und „nur eines gleichzeitig“ prüfen, bevor bis zu 1 GB gelesen werden (der Controller
  // schreibt das Paket dann direkt in eine temporäre Datei, nicht in den Speicher)
  app.use(guardScormUpload());
  app.useBodyParser('json', { limit: '25mb' });
  // hinter dem mitgelieferten nginx (oder einem anderen Proxy): echte Client-Adresse aus X-Forwarded-For (Anmelde-Sperre je IP)
  if (process.env.TRUST_PROXY) app.set('trust proxy', /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY === 'true' ? 1 : process.env.TRUST_PROXY);
  // Abfrageparameter immer als einfacher Text (`?q=a&q=b` wäre sonst eine Liste und `q.trim()` ein Absturz = 500)
  app.set('query parser', parseQuery);
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();
  if (!config.isProduction) app.enableCors();
  // Automatisierungen (Regeln „wenn … dann …“ unter Einstellungen): Lesestand vor dem ersten Aufruf festhalten
  if (process.env.DISABLE_AUTOMATIONS !== '1') await app.get(AutomationService).start();
  await app.listen(config.port);
  log.log(`API läuft auf Port ${config.port}`);
  if (process.env.DISABLE_JOBS !== '1') startAttendanceJobs();
  // Benachrichtigungen per E-Mail (Ausgang)
  if (process.env.DISABLE_MAILER !== '1') startMailer();
  // Aufmaßblätter, die beim letzten Stopp noch gelesen wurden
  void resumeSheets().catch((e) => log.error(errText(e)));
  // eingegangene E-Mails, die noch nicht fertig verarbeitet sind (auch über die API eingelieferte)
  startInbox();
  // Rechnungseingang per E-Mail (SMTP-Relay vom Mailserver der Firma)
  const smtpPort = Number(process.env.INBOX_SMTP_PORT ?? 0);
  if (smtpPort) {
    const smtp = startSmtp(smtpPort);
    process.once('SIGTERM', () => {
      smtp.close();
      void stopOcr();
    });
  }
}

bootstrap().catch((err) => {
  console.error(`Start abgebrochen: ${errText(err)}`);
  process.exit(1);
});
