import { ConnectionModel, toConnection } from './records';
import type { Connection } from './types';

/** Only for work on the whole installation, such as setting up its defaults. */
export async function listAllConnections(): Promise<Connection[]> {
  const found = await ConnectionModel.find();
  return found.map(toConnection);
}
