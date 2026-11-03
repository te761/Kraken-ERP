import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { config } from './config';
import { runMigrations } from './db/client';
import { seed } from './db/seed';
import { registerAllModels } from './models';

async function bootstrap() {
  const log = new Logger('ERP');
  registerAllModels();
  if (config.migrateOnStart) {
    await runMigrations();
    await seed();
    log.log('Datenbank aktuell');
  }
  const app = await NestFactory.create(AppModule, { logger: ['error', 'warn', 'log'] });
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
