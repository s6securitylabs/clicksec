import type { NextApiRequest, NextApiResponse } from 'next';

import { readBrowserTelemetryConfig } from '@/browserTelemetryConfig';
import { HDX_SERVICE_NAME } from '@/config';
import type { NextApiConfigResponseData } from '@/types';

export default function handler(
  req: NextApiRequest,
  res: NextApiResponse<NextApiConfigResponseData>,
) {
  res.status(200).json({
    ...readBrowserTelemetryConfig(process.env),
    serviceName: HDX_SERVICE_NAME,
    appVersion: process.env.NEXT_PUBLIC_APP_VERSION,
  });
}
