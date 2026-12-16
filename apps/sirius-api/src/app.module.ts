import { IncludedService } from './included/service';
import { IncludedController } from './included/controller';
import { Controller, Get, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { LoggerModule } from 'nestjs-pino';
import { SiriusCoreModule } from '@sirius/core';
import { AuthModule } from '@sirius/auth';
import { ObservabilityModule, createLoggerConfig } from '@sirius/observability';
import { OpenAiCompatModule } from '@sirius/compat-openai';
import { ModelRegistryModule } from '@sirius/model-registry';
import { RoutingModule } from '@sirius/routing';
import { PolicyModule } from '@sirius/policy';
import { OpenAiProviderModule } from '@sirius/provider-openai';
import { AnthropicProviderModule } from '@sirius/provider-anthropic';
import { OllamaProviderModule } from '@sirius/provider-ollama';
import { LlamactlProviderModule } from '@sirius/provider-llamactl';
import { FromFileProviderModule } from '@sirius/provider-fromfile';
import { GatewayService } from './gateway.service';
import { ChatCompletionsController } from './controllers/chat-completions.controller';
import { ResponsesController } from './controllers/responses.controller';
import { EmbeddingsController } from './controllers/embeddings.controller';
import { ModelsController } from './controllers/models.controller';
import { HealthController } from './controllers/health.controller';

// Replaced at bundle time by the build script (--define SIRIUS_BUILD_COMMIT).
declare const SIRIUS_BUILD_COMMIT: string | undefined;

const profile = process.env.SIRIUS_PROFILE;
if (profile !== undefined && profile !== 'included-loopback' && profile !== 'default')
  throw Error('Unknown Sirius profile');
export const privateProfile = profile === 'included-loopback';
@Controller()
class PrivateHealth {
  @Get('health')
  health() {
    return {
      service: 'sirius-gateway',
      status: 'ok',
      profile: 'included-loopback',
      admissionEnabled: process.env.SIRIUS_INCLUDED_ENABLE === '1',
      build: {
        commit:
          typeof SIRIUS_BUILD_COMMIT === 'string' ? SIRIUS_BUILD_COMMIT : 'unknown',
      },
    };
  }
}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      ignoreEnvFile: privateProfile,
      envFilePath: ['.env.local', '.env'],
    }),
    LoggerModule.forRoot(createLoggerConfig()),

    ...(privateProfile
      ? []
      : [
          // Core
          SiriusCoreModule,

          // Cross-cutting
          AuthModule,
          ObservabilityModule,
          PolicyModule,

          // Domain
          OpenAiCompatModule,
          ModelRegistryModule,
          RoutingModule,

          // Providers (async config from env)
          OpenAiProviderModule.forRootAsync(),
          AnthropicProviderModule.forRootAsync(),
          OllamaProviderModule.forRootAsync(),
          LlamactlProviderModule.forRootAsync(),
          FromFileProviderModule.forRootAsync(),
        ]),
  ],
  controllers: [
    IncludedController,
    ...(privateProfile
      ? [PrivateHealth]
      : [
          HealthController,
          ChatCompletionsController,
          ResponsesController,
          EmbeddingsController,
          ModelsController,
        ]),
  ],
  providers: privateProfile ? [IncludedService] : [GatewayService, IncludedService],
})
export class AppModule {}
