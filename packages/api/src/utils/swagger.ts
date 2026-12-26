import { Application } from 'express';
import fs from 'fs';
import path from 'path';
import swaggerJsdoc from 'swagger-jsdoc';
import swaggerUi from 'swagger-ui-express';

export const swaggerOptions = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'HyperDX External API',
      description: 'API for managing HyperDX alerts and dashboards',
      version: '2.0.0',
    },
    servers: [
      {
        url: '/',
        description: 'Your HyperDX instance (http://<host>:<port>)',
      },
    ],
    tags: [
      {
        name: 'Dashboards',
        description:
          'Endpoints for managing dashboards and their visualizations',
      },
      {
        name: 'Alerts',
        description: 'Endpoints for managing monitoring alerts',
      },
      {
        name: 'Charts',
        description: 'Endpoints for querying chart data',
      },
      {
        name: 'Connections',
        description: 'Endpoints for managing ClickHouse connections',
      },
      {
        name: 'Sources',
        description: 'Endpoints for managing data sources',
      },
      {
        name: 'Webhooks',
        description: 'Endpoints for managing webhooks',
      },
      {
        name: 'Search',
        description:
          'Endpoints for querying raw data from log and trace sources',
      },
      {
        name: 'Threat Intelligence',
        description: 'Operator-managed MISP intelligence and firewall exports',
      },
    ],
    components: {
      securitySchemes: {
        BearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'API Key',
        },
      },
    },
    security: [
      {
        BearerAuth: [],
      },
    ],
  },
  // Keep the generated document stable across glob implementations. swagger-jsdoc
  // 6.3 updates its glob dependency, whose traversal order is reversed from 6.2.
  apis: [
    './src/routers/external-api/v2/alerts.ts',
    './src/routers/external-api/v2/charts.ts',
    './src/routers/external-api/v2/connections.ts',
    './src/routers/external-api/v2/dashboards.ts',
    './src/routers/external-api/v2/savedSearches.ts',
    './src/routers/external-api/v2/search.ts',
    './src/routers/external-api/v2/sources.ts',
    './src/routers/external-api/v2/team.ts',
    './src/routers/external-api/v2/threatIntel.ts',
    './src/routers/external-api/v2/webhooks.ts',
  ],
};

export function setupSwagger(app: Application) {
  const specs = swaggerJsdoc(swaggerOptions);

  // Serve swagger docs
  app.use('/api/v2/docs', swaggerUi.serve, swaggerUi.setup(specs));

  // Serve OpenAPI spec as JSON (needed for ReDoc)
  app.get('/api/v2/docs.json', (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.send(specs);
  });

  // Optionally save the spec to a file
  const outputPath = path.resolve(__dirname, '../../openapi.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, JSON.stringify(specs, null, 2));
}
