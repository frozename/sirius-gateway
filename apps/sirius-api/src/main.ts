import 'reflect-metadata';
import { assertLocalServerAllowed, localServerEnabled, serveLocal } from './local-server';
import { GatewayService } from './gateway.service';
import { ModelDiscoveryService } from '@sirius/model-registry';
import { OpenAiCompatService } from '@sirius/compat-openai';
import { NestFactory } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Logger } from 'nestjs-pino';
import { AppModule, privateProfile } from './app.module';
import { GatewayExceptionFilter } from './exception.filter';
import { ModelRegistryService } from '@sirius/model-registry';
import { RoutingService } from '@sirius/routing';
import { ProviderRegistry } from '@sirius/core';

async function bootstrap() {
  assertLocalServerAllowed(privateProfile);
  const bodyLimit = Number(process.env.SIRIUS_BODY_LIMIT_BYTES ?? 1_048_576);
  if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1) {
    throw new Error('SIRIUS_BODY_LIMIT_BYTES must be a positive integer');
  }
  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      bodyLimit,
      requestTimeout: 120_000,
    }),
    { bufferLogs: true },
  );

  app.useLogger(app.get(Logger));
  app.useGlobalFilters(new GatewayExceptionFilter());

  const config = app.get(ConfigService);
  const corsOrigin = config.get<string>('SIRIUS_CORS_ORIGIN', '*');

  if (!privateProfile) app.enableCors({ origin: corsOrigin });

  // Propagate X-Request-Id on responses
  const fastify = app.getHttpAdapter().getInstance();
  fastify.addHook('onSend', (request, reply, _payload, done) => {
    reply.header('X-Request-Id', request.id);
    done();
  });

  app.enableShutdownHooks();

  const port = config.get<number>('SIRIUS_PORT', 3000);
  const host = privateProfile ? '127.0.0.1' : config.get<string>('SIRIUS_HOST', '0.0.0.0');

  // The local server: bearer keys, 127.0.0.1 only, no browsers, native stream cancellation.
  if (localServerEnabled()) {
    await app.init();
    const registry = app.get(ModelRegistryService);
    const discovery = app.get(ModelDiscoveryService);
    serveLocal(app.get(GatewayService), app.get(OpenAiCompatService), Number(port), bodyLimit,
      async (models) => {
        const missing = new Set(models.filter((m) => !registry.resolveModel(m.id)).map((m) => m.provider));
        for (const provider of missing) await discovery.backfillProviderByName(provider);
      });
    return;
  }
  await app.listen(port, host);

  const logger = app.get(Logger);
  if (privateProfile) {
    logger.log(`Private Sirius Gateway listening on http://${host}:${port}`);
    return;
  }
  const modelRegistry = app.get(ModelRegistryService);
  const routingService = app.get(RoutingService);
  const providerRegistry = app.get(ProviderRegistry);

  const providers = providerRegistry.getNames();
  const models = modelRegistry.listModels();

  logger.log(`Sirius Gateway started on http://${host}:${port}`);
  logger.log(`Active Providers: ${providers.join(', ')}`);
  logger.log(`Configured Models: ${models.length}`);
  logger.log(`Default Routing Strategy: ${routingService.getDefaultStrategy()}`);
}

bootstrap();
