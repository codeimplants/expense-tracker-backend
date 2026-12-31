import type { Config } from '../config';
import type { Services } from '../context';
import type { Db } from '../db';
import { createAuth } from './auth';
import { createGoogle } from './google';
import { LiveBus } from './live-bus';
import { createMailer } from './mailer';
import { createOtp } from './otp';
import { createFirebase, createPush, type PushSender } from './push';
import { createRates } from './rates';
import { createStorage } from './storage';

export function createServices(config: Config, db: Db, own: Partial<Services> & { pushSender?: PushSender } = {}): Services {
  const mailer = own.mailer ?? createMailer(config);
  const otp = own.otp !== undefined ? own.otp : createOtp(config);
  const bus = new LiveBus(db, config.databaseUrl);
  const auth = createAuth({ config, db, mailer, otp, onChange: (id) => bus.account(id) });
  bus.onAccountChange = auth.forget;
  const push = createPush(db, own.pushSender ?? (config.firebase ? createFirebase(config.firebase) : null));
  bus.onNews = () => void push.deliver();
  return {
    config, db, mailer, otp, auth, bus, push,
    google: own.google !== undefined ? own.google : createGoogle(config),
    storage: own.storage ?? createStorage(config.uploadDir, config.imageKit),
    rates: own.rates ?? createRates(db, config.ratesUrl),
  };
}
