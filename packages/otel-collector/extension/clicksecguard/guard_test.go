package clicksecguard

import (
	"context"
	"encoding/json"
	"testing"

	"go.opentelemetry.io/collector/component"
	"go.opentelemetry.io/collector/confmap"
	"go.opentelemetry.io/collector/extension"
)

func fixture(t *testing.T) map[string]any {
	t.Helper()
	var cfg map[string]any
	err := json.Unmarshal([]byte(`{
 "extensions":{"clicksec_guard/managed":{"contracts":[{
 "version":5,
 "pipelines":{"logs/pipe-protected":{"receivers":["otlp/hyperdx"],"processors":["redaction/managed","batch"],"exporters":["otlphttp/managed"]}},
 "receivers":{"otlp/hyperdx":{"protocols":{"http":{"endpoint":"127.0.0.1:4318"}}}},
 "processors":{"redaction/managed":{"blocked_key_patterns":["secret"]}},
 "exporters":{"otlphttp/managed":{"endpoint":"https://managed.invalid","encoding":"json","auth":{"authenticator":"bearertokenauth/managed"}}},
 "extensions":{"bearertokenauth/managed":{"scheme":"","tokens":["managed-token"]}},
 "connectors":{},
 "ownership":[{"signal":"logs","component":"otlp/hyperdx","consumers":["logs/pipe-protected"]}],
 "reservedPipelinePrefixes":["logs/pipe-","metrics/pipe-","traces/pipe-"]
 ,"reservedExporterTypes":["clickhouse"]
 ,"forbiddenPipelineIds":["metrics/promql"]
 ,"forbiddenExporterTypes":["prometheusremotewrite"]
 }]},"bearertokenauth/managed":{"scheme":"","tokens":["managed-token"]}},
 "receivers":{"otlp/hyperdx":{"protocols":{"http":{"endpoint":"127.0.0.1:4318"}}}},
 "processors":{"redaction/managed":{"blocked_key_patterns":["secret"]}},
 "exporters":{"otlphttp/managed":{"endpoint":"https://managed.invalid","encoding":"json","auth":{"authenticator":"bearertokenauth/managed"}}},
 "service":{"extensions":["clicksec_guard/managed","bearertokenauth/managed"],"pipelines":{"logs/pipe-protected":{"receivers":["otlp/hyperdx"],"processors":["redaction/managed","batch"],"exporters":["otlphttp/managed"]}}}
 }`), &cfg)
	if err != nil {
		t.Fatal(err)
	}
	return cfg
}

func TestGuard(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(map[string]any)
		reject bool
	}{
		{"unchanged", func(c map[string]any) {}, false},
		{"custom fork", func(c map[string]any) {
			pipelines(c)["logs/custom"] = map[string]any{"receivers": []any{"otlp/hyperdx"}, "exporters": []any{"debug"}}
		}, true},
		{"unclaimed traces", func(c map[string]any) {
			pipelines(c)["traces/custom"] = map[string]any{"receivers": []any{"otlp/hyperdx"}, "exporters": []any{"debug"}}
		}, false},
		{"independent logs", func(c map[string]any) {
			c["receivers"].(map[string]any)["file_log/custom"] = map[string]any{"include": []any{"/var/log/custom.log"}}
			pipelines(c)["logs/custom"] = map[string]any{"receivers": []any{"file_log/custom"}, "exporters": []any{"debug"}}
		}, false},
		{"forbidden shared metrics pipeline", func(c map[string]any) {
			c["receivers"].(map[string]any)["nop/foreign-team"] = map[string]any{}
			c["exporters"].(map[string]any)["nop/foreign-team"] = map[string]any{}
			pipelines(c)["metrics/promql"] = map[string]any{"receivers": []any{"nop/foreign-team"}, "exporters": []any{"nop/foreign-team"}}
		}, true},
		{"forbidden shared metrics pipeline alias", func(c map[string]any) {
			c["receivers"].(map[string]any)["nop/foreign-team"] = map[string]any{}
			c["exporters"].(map[string]any)["nop/foreign-team"] = map[string]any{}
			pipelines(c)["metrics /promql"] = map[string]any{"receivers": []any{"nop/foreign-team"}, "exporters": []any{"nop/foreign-team"}}
		}, true},
		{"forbidden shared metrics exporter", func(c map[string]any) {
			c["exporters"].(map[string]any)["prometheusremotewrite/foreign-team"] = map[string]any{"endpoint": "http://foreign-team.invalid/api/v1/write"}
		}, true},
		{"forbidden shared metrics exporter alias", func(c map[string]any) {
			c["exporters"].(map[string]any)["prometheusremotewrite /foreign-team"] = map[string]any{"endpoint": "http://foreign-team.invalid/api/v1/write"}
		}, true},
		{"independent metrics", func(c map[string]any) {
			c["receivers"].(map[string]any)["nop/custom"] = map[string]any{}
			c["exporters"].(map[string]any)["nop/custom"] = map[string]any{}
			pipelines(c)["metrics/custom"] = map[string]any{"receivers": []any{"nop/custom"}, "exporters": []any{"nop/custom"}}
		}, false},
		{"spaced protected receiver reference", func(c map[string]any) {
			pipelines(c)["logs/custom"] = map[string]any{"receivers": []any{"otlp /hyperdx"}, "exporters": []any{"debug"}}
		}, true},
		{"spaced service extension reference", func(c map[string]any) {
			c["service"].(map[string]any)["extensions"] = []any{GuardID, "bearertokenauth /managed"}
		}, true},
		{"receiver definition", func(c map[string]any) {
			c["receivers"].(map[string]any)["otlp/hyperdx"].(map[string]any)["operators"] = []any{
				map[string]any{"type": "json_parser", "parse_to": "attributes"},
				map[string]any{"type": "move", "from": "attributes.secret", "to": "attributes.safe"},
			}
		}, true},
		{"spaced protected receiver ID", func(c map[string]any) {
			c["receivers"].(map[string]any)["otlp /hyperdx"] = map[string]any{"protocols": map[string]any{"http": map[string]any{"endpoint": "0.0.0.0:4318"}}}
		}, true},
		{"exporter definition", func(c map[string]any) {
			c["exporters"].(map[string]any)["otlphttp/managed"].(map[string]any)["endpoint"] = "https://foreign.invalid"
		}, true},
		{"spaced protected exporter ID", func(c map[string]any) {
			c["exporters"].(map[string]any)["otlphttp /managed"] = map[string]any{"endpoint": "https://foreign.invalid"}
		}, true},
		{"spaced protected processor ID", func(c map[string]any) {
			c["processors"].(map[string]any)["redaction /managed"] = map[string]any{"blocked_key_patterns": []any{}}
		}, true},
		{"spaced protected extension ID", func(c map[string]any) {
			c["extensions"].(map[string]any)["bearertokenauth /managed"] = map[string]any{"tokens": []any{"foreign"}}
		}, true},
		{"spaced connector ID", func(c map[string]any) {
			c["connectors"] = map[string]any{"routing /foreign": map[string]any{}}
		}, true},
		{"unbound clickhouse exporter", func(c map[string]any) {
			c["exporters"].(map[string]any)["clickhouse/foreign"] = map[string]any{"endpoint": "${env:CLICKHOUSE_ENDPOINT}"}
		}, true},
		{"spaced clickhouse exporter type", func(c map[string]any) {
			c["exporters"].(map[string]any)["clickhouse /foreign"] = map[string]any{"endpoint": "${env:CLICKHOUSE_ENDPOINT}"}
		}, true},
		{"leading-space clickhouse exporter type", func(c map[string]any) {
			c["exporters"].(map[string]any)[" clickhouse/foreign"] = map[string]any{"endpoint": "${env:CLICKHOUSE_ENDPOINT}"}
		}, true},
		{"spaced protected clickhouse exporter name", func(c map[string]any) {
			c["exporters"].(map[string]any)["clickhouse/ rrweb"] = map[string]any{"endpoint": "${env:CLICKHOUSE_ENDPOINT}"}
		}, true},
		{"unicode-spaced clickhouse exporter type", func(c map[string]any) {
			c["exporters"].(map[string]any)["clickhouse\u0085/foreign"] = map[string]any{"endpoint": "${env:CLICKHOUSE_ENDPOINT}"}
		}, true},
		{"extension definition", func(c map[string]any) {
			c["extensions"].(map[string]any)["bearertokenauth/managed"].(map[string]any)["header"] = "x-clicksec-route"
		}, true},
		{"deleted exporter", func(c map[string]any) {
			delete(c["exporters"].(map[string]any), "otlphttp/managed")
		}, true},
		{"exemption leaf", func(c map[string]any) {
			c["processors"].(map[string]any)["redaction/managed"].(map[string]any)["ignored_key_patterns"] = []any{"secret"}
		}, true},
		{"processor replacement", func(c map[string]any) {
			pipelines(c)["logs/pipe-protected"].(map[string]any)["processors"] = []any{"batch"}
		}, true},
		{"deleted pipeline", func(c map[string]any) { delete(pipelines(c), "logs/pipe-protected") }, true},
		{"reserved pipeline", func(c map[string]any) {
			pipelines(c)["logs/pipe-local"] = map[string]any{"receivers": []any{"file_log/custom"}, "exporters": []any{"debug"}}
		}, true},
		{"spaced pipeline signal", func(c map[string]any) {
			pipelines(c)["logs /pipe-protected"] = map[string]any{"receivers": []any{"otlp/hyperdx"}, "exporters": []any{"debug"}}
		}, true},
		{"leading-space pipeline signal", func(c map[string]any) {
			pipelines(c)[" logs/pipe-protected"] = map[string]any{"receivers": []any{"otlp/hyperdx"}, "exporters": []any{"debug"}}
		}, true},
		{"unicode-spaced pipeline signal", func(c map[string]any) {
			pipelines(c)["logs\u0085/pipe-protected"] = map[string]any{"receivers": []any{"otlp/hyperdx"}, "exporters": []any{"debug"}}
		}, true},
		{"batch tuning", func(c map[string]any) { c["processors"].(map[string]any)["batch"] = map[string]any{"timeout": "1s"} }, false},
		{"disabled guard", func(c map[string]any) { c["service"].(map[string]any)["extensions"] = []any{} }, true},
		{"missing contract", func(c map[string]any) { delete(c["extensions"].(map[string]any), GuardID) }, true},
		{"empty contract", func(c map[string]any) {
			c["extensions"].(map[string]any)[GuardID] = map[string]any{"contracts": []any{}}
		}, true},
		{"missing forbidden pipeline scope", func(c map[string]any) {
			delete(object(object(c["extensions"])[GuardID])["contracts"].([]any)[0].(map[string]any), "forbiddenPipelineIds")
		}, true},
		{"missing forbidden exporter scope", func(c map[string]any) {
			delete(object(object(c["extensions"])[GuardID])["contracts"].([]any)[0].(map[string]any), "forbiddenExporterTypes")
		}, true},
		{"invalid forbidden pipeline scope", func(c map[string]any) {
			object(object(c["extensions"])[GuardID])["contracts"].([]any)[0].(map[string]any)["forbiddenPipelineIds"] = []any{" metrics/promql"}
		}, true},
		{"invalid forbidden exporter scope", func(c map[string]any) {
			object(object(c["extensions"])[GuardID])["contracts"].([]any)[0].(map[string]any)["forbiddenExporterTypes"] = []any{"prometheusremotewrite/foreign"}
		}, true},
	} {
		t.Run(test.name, func(t *testing.T) {
			c := fixture(t)
			test.change(c)
			err := NewConverterFactory().Create(confmap.ConverterSettings{}).Convert(context.Background(), confmap.NewFromStringMap(c))
			if (err != nil) != test.reject {
				t.Fatalf("reject=%v error=%v", test.reject, err)
			}
		})
	}
}

func TestGuardAllowsBootstrapProcessorsWhenContractLeavesThemUnmanaged(t *testing.T) {
	cfg := fixture(t)
	guard := object(object(cfg["extensions"])[GuardID])
	contracts := guard["contracts"].([]any)
	contractPipeline := object(object(contracts[0])["pipelines"])["logs/pipe-protected"]
	delete(object(contractPipeline), "processors")

	if err := NewConverterFactory().Create(confmap.ConverterSettings{}).Convert(
		context.Background(),
		confmap.NewFromStringMap(cfg),
	); err != nil {
		t.Fatalf("rejected bootstrap-owned processors: %v", err)
	}
}

func pipelines(c map[string]any) map[string]any {
	return c["service"].(map[string]any)["pipelines"].(map[string]any)
}

func TestMarkerRequiresConverter(t *testing.T) {
	converterRan.Store(false)
	factory := NewFactory()
	settings := extension.Settings{ID: component.NewIDWithName(factory.Type(), "managed")}
	if _, err := factory.Create(context.Background(), settings, factory.CreateDefaultConfig()); err == nil {
		t.Fatal("marker ran without converter")
	}
	if err := NewConverterFactory().Create(confmap.ConverterSettings{}).Convert(context.Background(), confmap.NewFromStringMap(fixture(t))); err != nil {
		t.Fatal(err)
	}
	if _, err := factory.Create(context.Background(), settings, factory.CreateDefaultConfig()); err != nil {
		t.Fatal(err)
	}
}
