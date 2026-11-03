import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module';
import { config } from './config';
import { runMigrations } from './db/client';
import { seed } from './db/seed';
import { registerAllModels } from './models';

async function bootstrap() {
  const log = new Logger('Kraken');
  registerAllModels();
  if (config.migrateOnStart) {
    await runMigrations();
    await seed();
    log.log('Datenbank aktuell');
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { logger: ['error', 'warn', 'log'] });
  // Fotos und Unterschriften kommen als Base64 – größere Anfragen erlauben
  app.useBodyParser('json', { limit: '25mb' });
  app.setGlobalPrefix('api');
  app.enableShutdownHooks();
  if (!config.isProduction) app.enableCors();
  await app.listen(config.port);
  log.log(`API läuft auf Port ${config.port}`);
}

bootstrap().catch((err) => {
  console.error(err);
  process.exit(1);
});
