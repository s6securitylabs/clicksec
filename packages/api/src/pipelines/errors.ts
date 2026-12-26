import { BaseError, StatusCode } from '@/utils/errors';

export class PipelineSchemaVersionError extends BaseError {
  constructor() {
    super(
      'PipelineSchemaVersionError',
      StatusCode.BAD_REQUEST,
      true,
      'Unsupported pipeline schema version',
    );
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class PipelineValidationError extends BaseError {
  readonly issuePaths: string[];

  constructor(issuePaths: string[]) {
    super(
      'PipelineValidationError',
      StatusCode.BAD_REQUEST,
      true,
      'Pipeline definition failed validation',
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.issuePaths = [...new Set(issuePaths)].sort();
  }
}

export type PipelinePreviewErrorCode =
  | 'busy'
  | 'capture_invalid'
  | 'cleanup_failed'
  | 'collector_failed'
  | 'collector_start_failed'
  | 'input_limit'
  | 'invalid_request'
  | 'output_limit'
  | 'runner_unavailable'
  | 'timeout'
  | 'unsupported_component';

export class PipelinePreviewError extends BaseError {
  readonly code: PipelinePreviewErrorCode;

  constructor(
    code: PipelinePreviewErrorCode,
    description: string,
    statusCode: StatusCode = StatusCode.BAD_REQUEST,
  ) {
    super('PipelinePreviewError', statusCode, true, description);
    Object.setPrototypeOf(this, new.target.prototype);
    this.code = code;
  }
}
