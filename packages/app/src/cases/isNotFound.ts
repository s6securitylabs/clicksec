const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null;

/** The server answered, and what was asked for is not there. */
export const isNotFound = (error: unknown) =>
  isObject(error) &&
  'response' in error &&
  isObject(error.response) &&
  'status' in error.response &&
  error.response.status === 404;
