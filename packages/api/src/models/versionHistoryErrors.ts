import { BaseError, StatusCode } from '@/utils/errors';

export class VersionConflictError extends BaseError {
  constructor() {
    super(
      'VersionConflictError',
      StatusCode.CONFLICT,
      true,
      'Versioned mutation conflicted',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
