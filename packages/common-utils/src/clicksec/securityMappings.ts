/** Fixed, versioned source formats shared by validation and authoring. */
export const SELECTED_SECURITY_MAPPINGS = {
  'security/cloudtrail-console-v1': {
    version: 1,
    sourceFormat: 'AWS CloudTrail 1.08 ConsoleLogin (IAMUser)',
    description:
      'Maps individual CloudTrail 1.08 IAM-user ConsoleLogin records with a known result. Other records stay unclassified. Preserves the body and native timestamp; OCSF time comes from eventTime.',
  },
  'security/suricata-verdict-v1': {
    version: 1,
    sourceFormat: 'Suricata 7 EVE alert final verdict',
    description:
      'Maps Suricata EVE alerts with a final pass/drop verdict and TCP/UDP endpoints. An alert action alone is insufficient. Preserves the body and native timestamp; OCSF time comes from timestamp.',
  },
  'security/suricata-dns-v1': {
    version: 1,
    sourceFormat: 'Suricata 7 EVE DNS query / v2 response',
    description:
      'Maps Suricata EVE A/AAAA queries and version-2 NOERROR/NXDOMAIN responses. Other records stay unclassified. Preserves the body and native timestamp; answer contents remain in the original record.',
  },
} as const;

export type SelectedSecurityMapping = keyof typeof SELECTED_SECURITY_MAPPINGS;
export const isSelectedSecurityMapping = (
  preset: string,
): preset is SelectedSecurityMapping =>
  Object.hasOwn(SELECTED_SECURITY_MAPPINGS, preset);
