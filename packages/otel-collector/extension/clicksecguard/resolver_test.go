package clicksecguard

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/confmap"
	"go.opentelemetry.io/collector/confmap/provider/envprovider"
	"go.opentelemetry.io/collector/confmap/provider/yamlprovider"
)

func resolveLayers(t *testing.T, layers ...map[string]any) error {
	t.Helper()
	uris := []string{}
	for _, layer := range layers {
		data, err := json.Marshal(layer)
		if err != nil {
			t.Fatal(err)
		}
		uris = append(uris, "yaml:"+string(data))
	}
	resolver, err := confmap.NewResolver(confmap.ResolverSettings{
		URIs: uris, DefaultScheme: "env",
		ProviderFactories:  []confmap.ProviderFactory{yamlprovider.NewFactory(), envprovider.NewFactory()},
		ConverterFactories: []confmap.ConverterFactory{NewConverterFactory()},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer resolver.Shutdown(context.Background())
	_, err = resolver.Resolve(context.Background())
	return err
}

func TestFinalMergedResolver(t *testing.T) {
	for _, test := range []struct {
		name   string
		custom string
		reject bool
	}{
		{"redaction exemption", `{"processors":{"redaction/managed":{"ignored_key_patterns":["secret"]}}}`, true},
		{"new fork", `{"service":{"pipelines":{"logs/custom":{"receivers":["otlp/hyperdx"],"exporters":["debug"]}}}}`, true},
		{"managed receiver mutation", `{"receivers":{"otlp/hyperdx":{"operators":[{"type":"json_parser","parse_to":"attributes"},{"type":"move","from":"attributes.secret","to":"attributes.safe"}]}}}`, true},
		{"managed exporter mutation", `{"exporters":{"otlphttp/managed":{"headers":{"x-clicksec-route":"foreign"}}}}`, true},
		{"managed extension mutation", `{"extensions":{"bearertokenauth/managed":{"header":"x-clicksec-route"}}}`, true},
		{"contract injection replaced atomically", `{"extensions":{"clicksec_guard/managed":{"contracts":[{"version":999,"processors":{}}]}}}`, false},
		{"harmless tuning and unclaimed signal", `{"processors":{"batch":{"timeout":"1s"}},"service":{"pipelines":{"traces/custom":{"receivers":["otlp/hyperdx"],"exporters":["debug"]}}}}`, false},
		{"independent receiver", `{"receivers":{"file_log/custom":{"include":["/var/log/custom.log"]}},"service":{"pipelines":{"logs/custom":{"receivers":["file_log/custom"],"exporters":["debug"]}}}}`, false},
		{"forbidden shared metrics pipeline", `{"receivers":{"nop/foreign-team":{}},"exporters":{"nop/foreign-team":{}},"service":{"pipelines":{"metrics/promql":{"receivers":["nop/foreign-team"],"exporters":["nop/foreign-team"]}}}}`, true},
		{"forbidden shared metrics pipeline alias", `{"receivers":{"nop/foreign-team":{}},"exporters":{"nop/foreign-team":{}},"service":{"pipelines":{"metrics /promql":{"receivers":["nop/foreign-team"],"exporters":["nop/foreign-team"]}}}}`, true},
		{"forbidden shared metrics exporter", `{"exporters":{"prometheusremotewrite/foreign-team":{"endpoint":"http://foreign-team.invalid/api/v1/write"}}}`, true},
		{"forbidden shared metrics exporter alias", `{"exporters":{"prometheusremotewrite /foreign-team":{"endpoint":"http://foreign-team.invalid/api/v1/write"}}}`, true},
		{"independent metrics recovery", `{"receivers":{"nop/custom":{}},"exporters":{"nop/custom":{}},"service":{"pipelines":{"metrics/custom":{"receivers":["nop/custom"],"exporters":["nop/custom"]}}}}`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			var custom map[string]any
			if err := json.Unmarshal([]byte(test.custom), &custom); err != nil {
				t.Fatal(err)
			}
			if err := resolveLayers(t, map[string]any{}, custom, fixture(t)); (err != nil) != test.reject {
				t.Fatalf("reject=%v error=%v", test.reject, err)
			}
		})
	}
}

func TestCompilerWireContract(t *testing.T) {
	path := os.Getenv("CLICKSEC_TEST_CONFIG")
	if path == "" {
		t.Skip("set CLICKSEC_TEST_CONFIG to compiler-generated JSON")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var compiled map[string]any
	if err = json.Unmarshal(data, &compiled); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CLICKSEC_GATEWAY_ID", "guard-test-gateway")
	t.Setenv("CLICKSEC_GATEWAY_INCARNATION", "guard-test-incarnation")
	if err = resolveLayers(t, compiled); err != nil {
		t.Fatal(err)
	}
	for id := range object(compiled["connectors"]) {
		if !strings.HasPrefix(id, "clicksec_lifecycle/") {
			continue
		}
		for _, direction := range []string{"receivers", "exporters"} {
			custom := map[string]any{"service": map[string]any{"pipelines": map[string]any{"logs/custom": map[string]any{direction: []any{id}}}}}
			if err = resolveLayers(t, custom, compiled); err == nil {
				t.Fatalf("accepted extra connector %s", direction)
			}
		}
	}
	guard := object(object(compiled["extensions"])[GuardID])
	contracts, ok := guard["contracts"].([]any)
	if !ok || len(contracts) != 1 {
		t.Fatal("compiler contract is missing")
	}
	for id := range object(object(contracts[0])["exporters"]) {
		custom := map[string]any{"exporters": map[string]any{id: map[string]any{"headers": map[string]any{"x-clicksec-route": "foreign"}}}}
		if err = resolveLayers(t, custom, compiled); err == nil {
			t.Fatalf("accepted exporter override for %s", id)
		}
	}
	protectedExtensions := object(object(contracts[0])["extensions"])
	for _, id := range []string{"bearertokenauth/hyperdx", "file_storage/clicksec-lifecycle-protected"} {
		if _, exists := protectedExtensions[id]; !exists {
			t.Fatalf("compiler contract omitted referenced extension %s", id)
		}
	}
	custom := map[string]any{"extensions": map[string]any{"bearertokenauth/hyperdx": map[string]any{"header": "x-clicksec-route"}}}
	if err = resolveLayers(t, custom, compiled); err == nil {
		t.Fatal("accepted referenced authentication extension override")
	}
}

func TestCompilerWriterWireContract(t *testing.T) {
	path := os.Getenv("CLICKSEC_TEST_WRITER_CONFIG")
	if path == "" {
		t.Skip("set CLICKSEC_TEST_WRITER_CONFIG to compiler-generated writer JSON")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var compiled map[string]any
	if err = json.Unmarshal(data, &compiled); err != nil {
		t.Fatal(err)
	}
	convert := func(candidate map[string]any) error {
		return NewConverterFactory().Create(confmap.ConverterSettings{}).Convert(
			context.Background(),
			confmap.NewFromStringMap(candidate),
		)
	}
	if err = convert(compiled); err != nil {
		t.Fatalf("compiler writer contract rejected: %v", err)
	}
	clone := func() map[string]any {
		var candidate map[string]any
		if err := json.Unmarshal(data, &candidate); err != nil {
			t.Fatal(err)
		}
		return candidate
	}

	rewired := clone()
	pipeline := object(pipelines(rewired)["logs/out-default"])
	if pipeline == nil {
		t.Fatal("compiler writer contract omitted logs/out-default")
	}
	pipeline["exporters"] = []any{"clickhouse/foreign"}
	if err = convert(rewired); err == nil {
		t.Fatal("accepted baseline writer pipeline rewire")
	}
	for _, id := range []string{"logs /out-default", " logs/out-default", "logs/ out-default", "logs\u0085/out-default"} {
		aliased := clone()
		pipelines(aliased)[id] = map[string]any{
			"receivers": []any{"otlp/hyperdx"},
			"exporters": []any{"debug"},
		}
		if err = convert(aliased); err == nil {
			t.Fatalf("accepted aliased baseline pipeline %q", id)
		}
	}
	componentAlias := clone()
	object(componentAlias["receivers"])["otlp /hyperdx"] = map[string]any{
		"protocols": map[string]any{"http": map[string]any{"endpoint": "0.0.0.0:4318"}},
	}
	if err = convert(componentAlias); err == nil {
		t.Fatal("accepted aliased protected receiver")
	}
	referenceAlias := clone()
	pipelines(referenceAlias)["logs/custom"] = map[string]any{
		"receivers": []any{"otlp /hyperdx"},
		"exporters": []any{"debug"},
	}
	if err = convert(referenceAlias); err == nil {
		t.Fatal("accepted aliased protected receiver reference")
	}

	for _, id := range []string{"clickhouse/foreign", "clickhouse /foreign", " clickhouse/foreign", "clickhouse/ rrweb", "clickhouse\u0085/foreign"} {
		added := clone()
		object(added["exporters"])[id] = map[string]any{
			"endpoint": "${env:CLICKHOUSE_ENDPOINT}",
		}
		if err = convert(added); err == nil {
			t.Fatalf("accepted unbound ClickHouse exporter %q", id)
		}
	}
	sharedPipeline := clone()
	object(sharedPipeline["receivers"])["nop/foreign-team"] = map[string]any{}
	object(sharedPipeline["exporters"])["nop/foreign-team"] = map[string]any{}
	pipelines(sharedPipeline)["metrics/promql"] = map[string]any{
		"receivers": []any{"nop/foreign-team"},
		"exporters": []any{"nop/foreign-team"},
	}
	if err = convert(sharedPipeline); err == nil {
		t.Fatal("accepted forbidden shared metrics pipeline")
	}
	sharedExporter := clone()
	object(sharedExporter["exporters"])["prometheusremotewrite/foreign-team"] = map[string]any{
		"endpoint": "http://foreign-team.invalid/api/v1/write",
	}
	if err = convert(sharedExporter); err == nil {
		t.Fatal("accepted forbidden shared metrics exporter")
	}
}
