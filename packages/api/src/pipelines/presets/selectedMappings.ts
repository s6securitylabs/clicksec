import {
  SELECTED_SECURITY_MAPPINGS,
  type SelectedSecurityMapping,
} from '@hyperdx/common-utils/dist/clicksec/securityMappings';

import {
  ECS_VERSION,
  type TransformProcessorConfig,
} from '@/pipelines/presets/normalization';
import { JSON_PARSE_CACHE_STATEMENTS } from '@/pipelines/presets/parsing';

// Only code-authored expressions enter OTTL. Never merge arbitrary source keys
// into attributes: a body claiming ECS/OCSF or ClickSec metadata is still data.
const parsed = 'log.cache["clicksec_parsed"]';
const mapped = 'log.cache["clicksec_selected"]';
const time = 'log.cache["clicksec_selected_time"]';
const input = (key: string) => `${parsed}["${key}"]`;
const text = (value: string, max = 256) =>
  `IsString(${value}) and Len(${value}) > 0 and Len(${value}) <= ${max}`;
const ip = (value: string) =>
  `IsString(${value}) and IsInCIDR(${value}, ["0.0.0.0/0", "::/0"])`;
const integer = (value: string, max: number) =>
  `(IsInt(${value}) or IsDouble(${value})) and Int(${value}) == ${value} and ${value} >= 0 and ${value} <= ${max}`;
const set = (key: string, value: string, condition = 'true') =>
  `set(${mapped}["${key}"], ${value}) where ${mapped} != nil and ${condition}`;
const ocsf = (key: string, value: string, condition = 'true') =>
  `set(${mapped}["ocsf"]["${key}"], ${value}) where ${mapped} != nil and ${condition}`;

const render = (preset: SelectedSecurityMapping): TransformProcessorConfig => {
  const auth = preset === 'security/cloudtrail-console-v1';
  const dns = preset === 'security/suricata-dns-v1';
  const sourceTime = input(auth ? 'eventTime' : 'timestamp');
  const sourceIp = input(auth ? 'sourceIPAddress' : 'src_ip');
  const dnsObject = input('dns');
  const verdict = `${input('verdict')}["action"]`;
  const user = `${input('userIdentity')}["userName"]`;
  const result = `${input('responseElements')}["ConsoleLogin"]`;
  const query = `${dnsObject}["type"] == "query"`;
  const response = `${dnsObject}["type"] == "answer"`;
  const questionNamePattern =
    '^([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?[.])*[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?[.]?$';
  const guard = [
    `IsMap(${parsed})`,
    ip(sourceIp),
    ...(auth
      ? [
          `${input('eventVersion')} == "1.08"`,
          `${input('eventSource')} == "signin.amazonaws.com"`,
          `${input('eventType')} == "AwsConsoleSignIn"`,
          `${input('eventName')} == "ConsoleLogin"`,
          `IsMap(${input('userIdentity')})`,
          `${input('userIdentity')}["type"] == "IAMUser"`,
          text(user),
          `IsMap(${input('responseElements')})`,
          `(${result} == "Success" or ${result} == "Failure")`,
        ]
      : [
          ip(input('dest_ip')),
          `(${input('proto')} == "TCP" or ${input('proto')} == "UDP")`,
          ...(dns
            ? [
                `${input('event_type')} == "dns"`,
                `IsMap(${dnsObject})`,
                integer(`${dnsObject}["id"]`, 65535),
                `((${query} and (${dnsObject}["version"] == nil or ${dnsObject}["version"] == 2) and ${text(`${dnsObject}["rrname"]`, 253)} and IsMatch(${dnsObject}["rrname"], ${JSON.stringify(questionNamePattern)}) and (${dnsObject}["rrtype"] == "A" or ${dnsObject}["rrtype"] == "AAAA")) or (${response} and ${dnsObject}["version"] == 2 and (${dnsObject}["rcode"] == "NOERROR" or ${dnsObject}["rcode"] == "NXDOMAIN")))`,
              ]
            : [
                `${input('event_type')} == "alert"`,
                `IsMap(${input('verdict')})`,
                `(${verdict} == "pass" or ${verdict} == "drop")`,
              ]),
        ]),
  ].join(' and ');
  const classUid = auth ? 3002 : dns ? 4003 : 4001;
  const activity = auth || dns ? 1 : 6;
  const marker = `clicksec.mapping.${preset.slice('security/'.length)}`;
  // The pinned Collector strptime parser can panic on impossible dates. Admit
  // complete calendar values before calling it, with an explicit 1970-2099
  // range that also keeps Unix nanoseconds within int64. No leap seconds.
  const year = '(19[7-9][0-9]|20[0-9]{2})';
  const leapYear = '(19(7[26]|8[048]|9[26])|20([02468][048]|[13579][26]))';
  const date = `(${year}-((0[13578]|1[02])-(0[1-9]|[12][0-9]|3[01])|(0[469]|11)-(0[1-9]|[12][0-9]|30)|02-(0[1-9]|1[0-9]|2[0-8]))|${leapYear}-02-29)`;
  const clock = 'T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]';
  const timestampPattern = `^${date}${clock}${auth ? 'Z' : '[.][0-9]{1,9}[+-]((0[0-9]|1[0-3])[0-5][0-9]|1400)'}$`;
  const statements = [
    `delete_key(log.cache, "clicksec_selected")`,
    `delete_key(log.cache, "clicksec_selected_time")`,
    ...JSON_PARSE_CACHE_STATEMENTS,
    `set(${time}, UnixNano(Time(${sourceTime}, "${auth ? '%Y-%m-%dT%H:%M:%SZ' : '%Y-%m-%dT%H:%M:%S.%f%z'}"))) where ${guard} and IsString(${sourceTime}) and IsMatch(${sourceTime}, ${JSON.stringify(timestampPattern)})`,
    `set(${mapped}, {"ecs.version": "${ECS_VERSION}", "event.category": ["${auth ? 'authentication' : 'network'}"], "source.ip": ${sourceIp}, "ocsf": {"category_uid": ${auth ? 3 : 4}, "class_uid": ${classUid}, "activity_id": ${activity}, "type_uid": ${classUid * 100 + activity}, "severity_id": 0, "time": Int(${time} / 1000000), "metadata": {"version": "1.8.0", "product": {"name": "${auth ? 'AWS CloudTrail' : 'Suricata'}", "vendor_name": "${auth ? 'Amazon Web Services' : 'OISF'}"}}, "src_endpoint": {"ip": ${sourceIp}}}}) where ${time} != nil and ${time} > 0`,
    ...(auth
      ? [
          set('user.name', user),
          set('event.action', '"ConsoleLogin"'),
          set('event.outcome', '"success"', `${result} == "Success"`),
          set('event.outcome', '"failure"', `${result} == "Failure"`),
          ocsf('user', `{"name": ${user}}`),
          ocsf('status_id', '1', `${result} == "Success"`),
          ocsf('status_id', '2', `${result} == "Failure"`),
        ]
      : [
          set('destination.ip', input('dest_ip')),
          ocsf('dst_endpoint', `{"ip": ${input('dest_ip')}}`),
          // EVE packet direction does not establish connection initiator.
          ...(!dns ? [ocsf('is_src_dst_assignment_known', 'false')] : []),
          set('network.transport', '"tcp"', `${input('proto')} == "TCP"`),
          set('network.transport', '"udp"', `${input('proto')} == "UDP"`),
          ...['src', 'dest'].flatMap(side => {
            const value = input(`${side}_port`);
            const endpoint = side === 'src' ? 'src_endpoint' : 'dst_endpoint';
            return [
              set(
                `${side === 'src' ? 'source' : 'destination'}.port`,
                `Int(${value})`,
                integer(value, 65535),
              ),
              `set(${mapped}["ocsf"]["${endpoint}"]["port"], Int(${value})) where ${mapped} != nil and ${integer(value, 65535)}`,
            ];
          }),
          ...(dns
            ? [
                set('network.protocol', '"dns"'),
                set('dns.id', `String(${dnsObject}["id"])`),
                set('dns.type', '"query"', query),
                set('dns.type', '"answer"', response),
                set('dns.question.name', `${dnsObject}["rrname"]`, query),
                set('dns.question.type', `${dnsObject}["rrtype"]`, query),
                ocsf(
                  'query',
                  `{"hostname": ${dnsObject}["rrname"], "type": ${dnsObject}["rrtype"]}`,
                  query,
                ),
                ocsf('activity_id', '2', response),
                ocsf('type_uid', '400302', response),
                // Suricata 7 uses LOG_DIR_FLOW for DNS: even response headers
                // already identify client then server. Do not reverse them.
                set('dns.response_code', `${dnsObject}["rcode"]`, response),
                ocsf(
                  'rcode_id',
                  '0',
                  `${response} and ${dnsObject}["rcode"] == "NOERROR"`,
                ),
                ocsf(
                  'rcode_id',
                  '3',
                  `${response} and ${dnsObject}["rcode"] == "NXDOMAIN"`,
                ),
              ]
            : [
                `set(${mapped}["ocsf"]["metadata"]["profiles"], ["security_control"]) where ${mapped} != nil`,
                set('event.action', verdict),
                set('event.type', '["allowed"]', `${verdict} == "pass"`),
                set('event.type', '["denied"]', `${verdict} == "drop"`),
                // A packet verdict says nothing about connection success.
                ocsf('action_id', '1', `${verdict} == "pass"`),
                ocsf('action_id', '2', `${verdict} == "drop"`),
              ]),
        ]),
    // Per-preset evidence avoids one mapping hiding a different unknown format.
    `set(log.cache["clicksec_selected_status"], "unclassified")`,
    `set(log.cache["clicksec_selected_status"], "classified") where ${mapped} != nil`,
    `set(log.cache["clicksec_selected_status"], "preserved") where log.attributes["ocsf"] != nil`,
    `set(log.attributes["${marker}.status"], log.cache["clicksec_selected_status"]) where log.attributes["${marker}.status"] == nil`,
    `set(log.attributes["${marker}.version"], ${SELECTED_SECURITY_MAPPINGS[preset].version}) where log.attributes["${marker}.version"] == nil`,
    `set(log.attributes["${marker}.time_unix_nano"], ${time}) where ${mapped} != nil and log.attributes["${marker}.time_unix_nano"] == nil`,
    `merge_maps(log.attributes, ${mapped}, "insert") where ${mapped} != nil`,
  ];
  return {
    log_statements: [{ context: 'log', error_mode: 'ignore', statements }],
  };
};

export const SELECTED_MAPPING_CONFIGS: Record<
  SelectedSecurityMapping,
  TransformProcessorConfig
> = {
  'security/cloudtrail-console-v1': render('security/cloudtrail-console-v1'),
  'security/suricata-verdict-v1': render('security/suricata-verdict-v1'),
  'security/suricata-dns-v1': render('security/suricata-dns-v1'),
};
