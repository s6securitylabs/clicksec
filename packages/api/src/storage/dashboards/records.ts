export { toId, toRecord } from '@/storage/records';

/** For populate(): the people who made and last changed a record. */
export const AUTHORS = ['createdBy', 'updatedBy'].map(path => ({
  path,
  select: 'email name',
}));
