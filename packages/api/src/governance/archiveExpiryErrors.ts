/** Storage observed all immutable originals, but at least one is not yet due. */
export class ArchiveExpiryNotDueError extends Error {
  constructor() {
    super('Original archive version has not reached retention age');
    this.name = 'ArchiveExpiryNotDueError';
  }
}
