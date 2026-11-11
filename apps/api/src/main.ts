import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { config } from './config';
import { runMigrations } from './db/client';
import { seed } from './db/seed';
import { registerAllModels } from './models';
import { listenCustomFields, loadCustomFields } from './core/customFields';
import { loadTerms } from './core/terms';
import { listenModules, loadModules } from './core/modules';
import { startSmtp } from './inbox/smtp';
import { stopOcr } from './inbox/reader';
import { startAttendanceJobs } from './attendance/jobs';
import { startMailer } from './notify/mailer';
import { resumeSheets } from './billing/sheets';

async function bootstrap() {
  const log = new Logger('Kraken');
  registerAllModels();
  if (config.migrateOnStart) {
    await runMigrations();
    await seed();
    log.log('Datenbank aktuell');
  }
  await loadCustomFields();
  await loadTerms();
  listenCustomFields();
  await loadModules();
  listenModules();
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn', 'log'] });
  // Fotos und Unterschriften kommen als Base64 – größere Anfragen erlauben
  app.useBodyParser('json', { limit: '25mb' });
  // SCORM-Pakete kommen als ZIP-Rohdaten (oft mit Videos)
  app.useBodyParser('raw', { type: ['application/zip', 'application/x-zip-compressed'], limit: '1gb' });
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();
  if (!config.isProduction) app.enableCors();
  await app.listen(config.port);
  log.log(`API läuft auf Port ${config.port}`);
  if (process.env.DISABLE_JOBS !== '1') startAttendanceJobs();
  // Benachrichtigungen per E-Mail (Ausgang)
  if (process.env.DISABLE_MAILER !== '1') startMailer();
  // Aufmaßblätter, die beim letzten Stopp noch gelesen wurden
  void resumeSheets().catch((e) => log.error(String(e)));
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
  console.error(err);
  process.exit(1);
});
