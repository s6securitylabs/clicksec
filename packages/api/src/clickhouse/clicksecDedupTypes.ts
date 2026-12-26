export type DedupInputRow = {
  locator: string;
  teamId: string;
  timestamp: string;
  body: string;
  eventId?: string;
  identityVersion?: string;
};

export type StoredDedupRow = {
  Locator: string;
  TeamId: string;
  Timestamp: string;
  Body: string;
  EventId: string;
  IdentityVersion: string;
  ContentHash: string;
  IngestVersion: number;
  CohortId: string;
};
