import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Inject,
  type MessageEvent,
  Module,
  NotFoundException,
  Param,
  Post,
  Sse,
  UnauthorizedException,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { SentryGlobalFilter, SentryModule } from '@sentry/nestjs/setup';
import { createModel } from './agents/model.js';
import { createNodes, createPool, createRuntime } from './runtime/create-runtime.js';
import type { EchoTraceRuntime } from './runtime/runtime.js';
import { map, type Observable, Subject } from 'rxjs';
import { z } from 'zod';
import { TOKEN_HEADER, tokenMatches } from './node/protocol.js';
import { StateStore } from './runtime/state-store.js';
import { TransactionSchema } from './scenario.js';

const RUNTIME = Symbol('RUNTIME');
const STORE = Symbol('STORE');
const INVALIDATIONS = Symbol('INVALIDATIONS');

@Controller('transactions')
class TransactionsController {
  constructor(@Inject(RUNTIME) private readonly runtime: EchoTraceRuntime) {}

  @Post('evaluate')
  evaluate(@Body() body: unknown) {
    const parsed = TransactionSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(z.prettifyError(parsed.error));
    return this.runtime.evaluate(parsed.data);
  }
}

/** Source-of-truth reads and the invalidation feed, for agent nodes in other processes. */
@Controller('state')
class StateController {
  constructor(
    @Inject(STORE) private readonly store: StateStore,
    @Inject(INVALIDATIONS) private readonly invalidations: Subject<string>,
  ) {}

  @Sse('invalidations')
  feed(@Headers(TOKEN_HEADER) token?: string): Observable<MessageEvent> {
    if (!tokenMatches(token)) throw new UnauthorizedException();
    return this.invalidations.pipe(map((key) => ({ data: { key } })));
  }

  @Get(':key')
  async read(@Param('key') key: string, @Headers(TOKEN_HEADER) token?: string) {
    if (!tokenMatches(token)) throw new UnauthorizedException();
    return this.store.get(key).catch(() => {
      throw new NotFoundException(`no state for ${key}`);
    });
  }
}

@Module({
  imports: [SentryModule.forRoot()],
  controllers: [TransactionsController, StateController],
  providers: [
    { provide: APP_FILTER, useClass: SentryGlobalFilter },
    { provide: STORE, useFactory: () => new StateStore(createPool()) },
    {
      // Postgres LISTEN, so writes from any process (scripts, other servers) reach the nodes.
      // ponytail: one dedicated connection for the server's lifetime, never released.
      provide: INVALIDATIONS,
      inject: [STORE],
      useFactory: async (store: StateStore) => {
        const changes = new Subject<string>();
        const client = await store.pool.connect();
        client.on('notification', (n) => n.payload && changes.next(n.payload));
        await client.query('LISTEN state_changed');
        return changes;
      },
    },
    {
      provide: RUNTIME,
      inject: [STORE],
      useFactory: (store: StateStore) =>
        createRuntime(store, createNodes(store), createModel(), {
          validate: process.env.ECHOTRACE_VALIDATE !== 'off',
          maxReplays: 2,
        }),
    },
  ],
})
export class AppModule {}
