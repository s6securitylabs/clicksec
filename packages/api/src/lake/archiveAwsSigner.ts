import { createRequire } from 'node:module';

import { z } from 'zod';

const request = z.object({
  host: z.string(),
  path: z.string(),
  method: z.string(),
  service: z.string(),
  region: z.string(),
  headers: z.record(z.string()),
  body: z.string().optional(),
});
const credentials = z.object({
  accessKeyId: z.string(),
  secretAccessKey: z.string(),
});
const moduleValue: unknown = createRequire(__filename)('aws4');
const signer = z
  .object({
    sign: z
      .function()
      .args(request, credentials)
      .returns(
        z
          .object({
            headers: z
              .record(z.union([z.string(), z.number()]))
              .transform(headers =>
                Object.fromEntries(
                  Object.entries(headers).map(([name, value]) => [
                    name,
                    String(value),
                  ]),
                ),
              ),
          })
          .passthrough(),
      ),
  })
  .parse(moduleValue);

/** Validate the CommonJS library boundary rather than asserting its shape. */
export const signArchiveS3 = signer.sign;
