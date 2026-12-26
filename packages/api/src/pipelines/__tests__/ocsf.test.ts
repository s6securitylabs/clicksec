import { OCSF_CONFIGS, OCSF_PRESET_CATALOG } from '@/pipelines/presets/ocsf';

it('pins a semantic authentication/network catalogue with complete required fields', () => {
  expect(Object.keys(OCSF_PRESET_CATALOG)).toEqual([
    'ocsf/auth-json-v1',
    'ocsf/network-json-v1',
  ]);
  expect(OCSF_PRESET_CATALOG['ocsf/auth-json-v1']).toMatchObject({
    schemaVersion: '1.8.0',
    classUid: 3002,
    categoryUid: 3,
    requiredInput: [
      'event_type',
      'action',
      'user',
      'destination_ip',
      'product_name',
      'product_vendor',
    ],
  });
  expect(OCSF_PRESET_CATALOG['ocsf/network-json-v1']).toMatchObject({
    schemaVersion: '1.8.0',
    classUid: 4001,
    categoryUid: 4,
  });
  for (const config of Object.values(OCSF_CONFIGS)) {
    const statements = config.log_statements[0].statements.join('\n');
    for (const field of [
      'activity_id',
      'category_uid',
      'class_uid',
      'severity_id',
      'time',
      'type_uid',
      'metadata',
    ])
      expect(statements).toContain(`"${field}"`);
    expect(statements).toContain('UnixMilli(log.time)');
    expect(statements).toContain('ocsf.mapping_status');
    expect(statements).not.toContain('set(log.body');
    expect(statements).not.toContain('${');
  }
});
