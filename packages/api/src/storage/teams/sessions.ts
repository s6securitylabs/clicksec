import MongoStore from 'connect-mongo';
import type { Store } from 'express-session';

import * as config from '@/config';

/** Where Express keeps sign-in sessions. They belong to no team. */
export const createSessionStore = (): Store =>
  new MongoStore({ mongoUrl: config.MONGO_URI });
