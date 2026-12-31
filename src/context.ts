import type { Config } from './config';
import type { Db } from './db';
import type { Auth } from './services/auth';
import type { Google } from './services/google';
import type { LiveBus } from './services/live-bus';
import type { Mailer } from './services/mailer';
import type { OtpSender } from './services/otp';
import type { Push } from './services/push';
import type { RateService } from './services/rates';
import type { Storage } from './services/storage';

export interface Actor {
  id: string;
  name: string;
  /** The signed-in device. Empty for work done by the server itself. */
  sessionId: string;
}
/** Everything the routes need. Tests pass their own adapters. */
export interface Services {
  config: Config;
  db: Db;
  auth: Auth;
  mailer: Mailer;
  otp: OtpSender | null;
  google: Google | null;
  storage: Storage;
  rates: RateService;
  bus: LiveBus;
  push: Push;
}
declare module 'fastify' {
  interface FastifyRequest {
    actor: Actor;
  }
}
