import { Module } from '@nestjs/common';
import { PLATFORM_CONFIG } from '../config/config.module.js';
import type { PlatformConfig } from '../config/config.loader.js';
import { SessionModule } from '../session/session.module.js';
import { C7Authorizer } from './authorizer.js';
import { C7Controller } from './c7.controller.js';
import { C7Service } from './c7.service.js';
import { NatsC7Source } from './nats-source.js';
import { C7SessionStore } from './session-store.js';
import { C7_CATCH_UP_SOURCE, C7_EVENT_SOURCE } from './tokens.js';
import type { C7CatchUpSource } from './c7.types.js';

@Module({
  imports: [SessionModule],
  controllers: [C7Controller],
  providers: [
    {
      provide: C7SessionStore,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig) =>
        new C7SessionStore({
          maxEventsPerSession: config.c7.maxEventsPerSession,
          maxProjectedEventsPerSession: config.c7.maxProjectedEventsPerSession,
        }),
    },
    {
      provide: C7_EVENT_SOURCE,
      inject: [PLATFORM_CONFIG],
      useFactory: (config: PlatformConfig) => new NatsC7Source(config.c7),
    },
    {
      provide: C7_CATCH_UP_SOURCE,
      inject: [C7_EVENT_SOURCE],
      useFactory: (source: C7CatchUpSource) => source,
    },
    C7Authorizer,
    C7Service,
  ],
  exports: [C7Service, C7SessionStore],
})
export class C7Module {}
