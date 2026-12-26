package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"flag"
	"fmt"
	"go/parser"
	"go/token"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestDefaults(t *testing.T) {
	data, err := renderConfig(func(key string) string {
		if key == "OPAMP_SERVER_URL" {
			return "https://opamp.example"
		}
		return ""
	})
	if err != nil {
		t.Fatal(err)
	}
	var config map[string]any
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	assertFixedSupervisorTelemetry(t, config)
	server := config["server"].(map[string]any)
	if server["endpoint"] != "https://opamp.example/v1/opamp" {
		t.Fatal(server)
	}
	if server["tls"].(map[string]any)["insecure_skip_verify"] != false {
		t.Fatal(server)
	}
	if _, exists := server["headers"]; exists {
		t.Fatal("unexpected auth header")
	}
	agent := config["agent"].(map[string]any)
	if agent["executable"] != "/otelcontribcol" {
		t.Fatal(agent)
	}
	if _, exists := agent["description"]; exists {
		t.Fatal("unexpected role description")
	}
	if _, exists := agent["args"]; exists {
		t.Fatal("unexpected args")
	}
	if len(config["capabilities"].(map[string]any)) != 8 {
		t.Fatal(config)
	}
}

func TestOptionalValuesAreLiteralScalars(t *testing.T) {
	for _, value := range []string{"normal", "01234567890123456789012345", "true", "null", "a: b # comment", "'\"\nserver:\n  tls:\n    insecure_skip_verify: true\n&anchor *alias", "/config with spaces/雪.yaml"} {
		t.Run(value, func(t *testing.T) {
			env := func(key string) string {
				if key == "OPAMP_AGENT_CONNECTION_SETTINGS" || key == "OPAMP_AGENT_CERTIFICATES" {
					return ""
				}
				if key == "OPAMP_SERVER_URL" {
					return "https://example.test"
				}
				if key == "OPAMP_TLS_INSECURE_SKIP_VERIFY" {
					return "true"
				}
				return value
			}
			data, err := renderConfig(env)
			if err != nil {
				t.Fatal(err)
			}
			var cfg map[string]any
			if err := json.Unmarshal(data, &cfg); err != nil {
				t.Fatal(err)
			}
			assertFixedSupervisorTelemetry(t, cfg)
			server := cfg["server"].(map[string]any)
			wantTLS := map[string]any{"insecure_skip_verify": true, "ca_file": value, "cert_file": value, "key_file": value, "server_name_override": value}
			if !reflect.DeepEqual(server["tls"], wantTLS) {
				t.Fatalf("TLS values changed: %v", server)
			}
			if !reflect.DeepEqual(server["headers"], map[string]any{"Authorization": value}) {
				t.Fatal(server)
			}
			agent := cfg["agent"].(map[string]any)
			if agent["instance_id"] != value {
				t.Fatal(agent)
			}
			if !reflect.DeepEqual(agent["args"], []any{value}) {
				t.Fatal(agent)
			}
			if !reflect.DeepEqual(agent["config_files"], []any{"/etc/otelcol-contrib/config.yaml", value}) {
				t.Fatal(agent)
			}
			wantDescription := map[string]any{
				"include_resource_attributes": true,
				"identifying_attributes":      map[string]any{"service.version": value},
				"non_identifying_attributes":  map[string]any{"clicksec.agent.role": value, "clicksec.label.compose-service": value, "clicksec.label.gateway-id": value, "clicksec.label.gateway-incarnation": value},
			}
			if !reflect.DeepEqual(agent["description"], wantDescription) {
				t.Fatal(agent)
			}
		})
	}
}

func TestConfmapExpansionIsEscaped(t *testing.T) {
	value := "${env:SECRET} $${file:/secret} $$ $(id) `id`"
	data, err := renderConfig(func(key string) string {
		if key == "OPAMP_AGENT_CONNECTION_SETTINGS" || key == "OPAMP_AGENT_CERTIFICATES" {
			return ""
		}
		if key == "OPAMP_TLS_INSECURE_SKIP_VERIFY" {
			return ""
		}
		return value
	})
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatal(err)
	}
	assertFixedSupervisorTelemetry(t, cfg)
	want := strings.ReplaceAll(value, "$", "$$")
	server := cfg["server"].(map[string]any)
	if server["headers"].(map[string]any)["Authorization"] != want {
		t.Fatal("auth can expand through confmap")
	}
	if cfg["agent"].(map[string]any)["instance_id"] != want {
		t.Fatal("identity can expand through confmap")
	}
}

func TestInvalidTLSBooleanFailsClosed(t *testing.T) {
	for _, value := range []string{"yes", "1", "false\nca_file: injected", "\"true\""} {
		_, err := renderConfig(func(key string) string {
			if key == "OPAMP_TLS_INSECURE_SKIP_VERIFY" {
				return value
			}
			return "https://example.test"
		})
		if err == nil {
			t.Fatalf("accepted invalid TLS boolean %q", value)
		}
	}
}

func TestManagedConnectionAndCertificateCapabilities(t *testing.T) {
	for _, role := range []string{"edge", "gateway"} {
		data, err := renderConfig(func(key string) string {
			return map[string]string{"CLICKSEC_AGENT_ROLE": role, "OPAMP_SERVER_URL": "https://opamp.example", "OPAMP_AGENT_CERTIFICATES": "true"}[key]
		})
		if err != nil {
			t.Fatal(err)
		}
		var cfg map[string]any
		if err := json.Unmarshal(data, &cfg); err != nil {
			t.Fatal(err)
		}
		assertFixedSupervisorTelemetry(t, cfg)
		if cfg["capabilities"].(map[string]any)["accepts_opamp_connection_settings"] != true || cfg["clicksec_certificates"] != true {
			t.Fatal(cfg)
		}
		attributes := cfg["agent"].(map[string]any)["description"].(map[string]any)["non_identifying_attributes"].(map[string]any)
		if attributes["clicksec.supervisor.connection.version"] != "1" || attributes["clicksec.supervisor.certificates"] != "enabled" {
			t.Fatal(attributes)
		}
	}
}

func TestManagedConnectionMayBeExplicitlyDisabled(t *testing.T) {
	data, err := renderConfig(func(key string) string {
		return map[string]string{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_AGENT_CONNECTION_SETTINGS": "false"}[key]
	})
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(data, &cfg); err != nil {
		t.Fatal(err)
	}
	if len(cfg["capabilities"].(map[string]any)) != 8 {
		t.Fatal(cfg)
	}
	attributes := cfg["agent"].(map[string]any)["description"].(map[string]any)["non_identifying_attributes"].(map[string]any)
	if _, exists := attributes["clicksec.supervisor.connection.version"]; exists {
		t.Fatal(attributes)
	}
}

func assertFixedSupervisorTelemetry(t *testing.T, cfg map[string]any) {
	t.Helper()
	want := map[string]any{"logs": map[string]any{"output_paths": []any{"stderr"}}}
	if !reflect.DeepEqual(cfg["telemetry"], want) {
		t.Fatal("supervisor telemetry must contain only fixed stderr output routing")
	}
	if _, exists := cfg["agent"].(map[string]any)["passthrough_logs"]; exists {
		t.Fatal("unexpected passthrough logging change")
	}
}

func TestFixedSupervisorTelemetryForAllRoles(t *testing.T) {
	for _, role := range []string{"", "edge", "gateway"} {
		t.Run("role="+role, func(t *testing.T) {
			data, err := renderConfig(func(key string) string {
				return map[string]string{"CLICKSEC_AGENT_ROLE": role, "OPAMP_SERVER_URL": "https://example.test"}[key]
			})
			if err != nil {
				t.Fatal(err)
			}
			var cfg map[string]any
			if err := json.Unmarshal(data, &cfg); err != nil {
				t.Fatal(err)
			}
			assertFixedSupervisorTelemetry(t, cfg)
		})
	}
}

// These flags are test-only. The standard-library-only serializer stage may
// skip integration; the actual supervisor build supplies both and cannot skip.
var supervisorSource = flag.String("clicksec-supervisor-source", "", "exact held-patched supervisor build source for offline loader tests")
var requireSupervisorLoader = flag.Bool("clicksec-require-supervisor-loader", false, "fail instead of skipping when the supervisor build source is absent")

func verifySupervisorSource(root string) error {
	if !filepath.IsAbs(root) {
		return fmt.Errorf("supervisor test source must be an absolute path")
	}
	for relative, expected := range map[string]string{
		"go.mod":                            "324d7ceec147ae0c9236a262467feb908d82822d129cd30afdcbed738f5f8a21",
		"go.sum":                            "670d76bb13f5e327ae33aa91d820ec1f2b14ae23dffb1f651cfba627477bdb69",
		"supervisor/telemetry/logger.go":    "ed79742ff5844b58651269c237c736fb42b0f13734da2ebd89f11cda0f158943",
		"supervisor/commander/commander.go": "f638ae1ce6229625f4aa019c95f200e33784543d2c8b703c45a0308e5f51b5d6",
	} {
		data, err := os.ReadFile(filepath.Join(root, relative))
		if err != nil {
			return fmt.Errorf("supervisor test source missing %s", relative)
		}
		if fmt.Sprintf("%x", sha256.Sum256(data)) != expected {
			return fmt.Errorf("supervisor test source pin mismatch: %s", relative)
		}
	}
	data, err := os.ReadFile(filepath.Join(root, "supervisor/config/config.go"))
	if err != nil || !regexp.MustCompile("ClicksecCertificates\\s+bool\\s+`mapstructure:\"clicksec_certificates\"`").Match(data) {
		return fmt.Errorf("supervisor test source lacks required held config patch")
	}
	return nil
}

func TestSupervisorLoaderProgramSyntax(t *testing.T) {
	if _, err := parser.ParseFile(token.NewFileSet(), "loader.go", supervisorLoaderProgram, parser.AllErrors); err != nil {
		t.Fatal(err)
	}
}

func TestSupervisorLoaderPinRefusesMissingAndWrongSources(t *testing.T) {
	if verifySupervisorSource("") == nil || verifySupervisorSource(t.TempDir()) == nil {
		t.Fatal("missing supervisor source accepted")
	}
	wrong := t.TempDir()
	if err := os.WriteFile(filepath.Join(wrong, "go.mod"), []byte("module wrong\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if verifySupervisorSource(wrong) == nil {
		t.Fatal("wrong supervisor module accepted")
	}
}

type supervisorLoaderFixture struct {
	OldPath, NewPath, Auth, ID                  string
	CA, Cert, Key, ServerName, CustomFile, Args string
	Managed, Certificates, InsecureSkipVerify   bool
}

func TestPinnedSupervisorLoaderAndLogger(t *testing.T) {
	if *supervisorSource == "" {
		if *requireSupervisorLoader {
			t.Fatal("required pinned supervisor loader source was not supplied")
		}
		t.Skip("stdlib-only stage: actual held-patched loader/logger gate is required separately in supervisor image-build stage")
	}
	if err := verifySupervisorSource(*supervisorSource); err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	// Dollar/file syntax references only harmless owned test input, never a real
	// secret path. An escaping regression cannot read a denied file or env value.
	literalFile := filepath.Join(root, "harmless-literal.json")
	if err := os.WriteFile(literalFile, []byte(`"harmless-file-sentinel"`), 0600); err != nil {
		t.Fatal(err)
	}
	values := []string{"fixture-auth", "'\"\nserver:\n  tls:\n    insecure_skip_verify: true\n&anchor *alias", "${env:CLICKSEC_SUPERVISOR_TEST_LITERAL} $${file:" + literalFile + "} $$ $(id) `id` 雪"}
	var fixtures []supervisorLoaderFixture
	for _, role := range []string{"", "edge", "gateway"} {
		for _, value := range values {
			fixture := map[string]string{
				"CLICKSEC_AGENT_ROLE": role, "OPAMP_SERVER_URL": "https://example.test",
				"OPAMP_AGENT_AUTH": value, "OPAMP_AGENT_INSTANCE_ID": "00112233-4455-6677-8899-aabbccddeeff",
				"CUSTOM_OTELCOL_CONFIG_FILE": value, "OTEL_AGENT_FEATURE_GATE_ARG": value,
				"OPAMP_TLS_CA_FILE": value, "OPAMP_TLS_CLIENT_CERT_FILE": value,
				"OPAMP_TLS_CLIENT_KEY_FILE": value, "OPAMP_TLS_SERVER_NAME": value,
				"CLICKSEC_IMAGE_SERVICE_VERSION": value, "CLICKSEC_GATEWAY_ID": value,
			}
			fixtures = append(fixtures, writeLoaderFixture(t, root, len(fixtures), fixture))
		}
	}
	for _, env := range []map[string]string{
		{"OPAMP_SERVER_URL": "https://example.test"},
		{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_SERVER_URL": "https://example.test", "OPAMP_AGENT_CERTIFICATES": "true"},
		{"CLICKSEC_AGENT_ROLE": "gateway", "OPAMP_SERVER_URL": "https://example.test", "OPAMP_AGENT_CERTIFICATES": "true"},
		{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_SERVER_URL": "https://example.test", "OPAMP_AGENT_CONNECTION_SETTINGS": "false"},
		{"CLICKSEC_AGENT_ROLE": "gateway", "OPAMP_SERVER_URL": "https://example.test", "OPAMP_TLS_INSECURE_SKIP_VERIFY": "true"},
	} {
		fixtures = append(fixtures, writeLoaderFixture(t, root, len(fixtures), env))
	}
	input, err := json.Marshal(fixtures)
	if err != nil {
		t.Fatal(err)
	}
	inputPath := filepath.Join(root, "fixtures.json")
	helperPath := filepath.Join(root, "loader.go")
	if err := os.WriteFile(inputPath, input, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(helperPath, []byte(supervisorLoaderProgram), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 120*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "go", "-C", *supervisorSource, "run", "-mod=readonly", "-buildvcs=false", helperPath, inputPath)
	// No downloads, workspaces, per-user Go settings or automatic toolchains.
	blocked := map[string]bool{"GOPROXY": true, "GOSUMDB": true, "GOTOOLCHAIN": true, "GOWORK": true, "GOENV": true, "GOFLAGS": true, "GO111MODULE": true, "CLICKSEC_SUPERVISOR_TEST_LITERAL": true}
	for _, entry := range os.Environ() {
		if !blocked[strings.SplitN(entry, "=", 2)[0]] {
			cmd.Env = append(cmd.Env, entry)
		}
	}
	cmd.Env = append(cmd.Env, "GOPROXY=off", "GOSUMDB=off", "GOTOOLCHAIN=local", "GOWORK=off", "GOENV=off", "GOFLAGS=", "GO111MODULE=on", "CLICKSEC_SUPERVISOR_TEST_LITERAL=harmless-env-sentinel", "DOTENV_CONFIG_PATH=/dev/null")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("offline pinned loader/logger gate failed: %v; stdout=%q; stderr=%q", err, stdout.String(), stderr.String())
	}
	var receipt struct {
		Cases         int
		Logger, Level string
	}
	if err := json.Unmarshal(stdout.Bytes(), &receipt); err != nil || receipt.Cases != len(fixtures) || receipt.Logger != "stderr" || receipt.Level != "info" {
		t.Fatal("missing exact loader/logger stdout receipt")
	}
	lines := strings.Split(strings.TrimSuffix(stderr.String(), "\n"), "\n")
	if len(lines) != len(fixtures) {
		t.Fatal("unexpected stderr sentinel count")
	}
	for index, line := range lines {
		var record struct {
			Level, Msg string
			Case       int
		}
		if err := json.Unmarshal([]byte(line), &record); err != nil || record.Level != "info" || record.Msg != "clicksec-supervisor-logging-sentinel" || record.Case != index {
			t.Fatal("malformed, unrelated or debug record in pinned logger stderr")
		}
	}
	if err := verifySupervisorSource(*supervisorSource); err != nil {
		t.Fatal(err)
	}
	t.Logf("required actual held-patched config.Load/NewLogger gate passed: %d cases; separately captured stderr sentinels; stdout receipt only; info unchanged", len(fixtures))
}

func writeLoaderFixture(t *testing.T, root string, index int, env map[string]string) supervisorLoaderFixture {
	t.Helper()
	data, err := renderConfig(func(key string) string { return env[key] })
	if err != nil {
		t.Fatal(err)
	}
	var projection map[string]any
	if err := json.Unmarshal(data, &projection); err != nil {
		t.Fatal(err)
	}
	assertFixedSupervisorTelemetry(t, projection)
	delete(projection, "telemetry")
	old, err := json.Marshal(projection)
	if err != nil {
		t.Fatal(err)
	}
	fixture := supervisorLoaderFixture{
		OldPath: filepath.Join(root, fmt.Sprintf("old-%d.json", index)), NewPath: filepath.Join(root, fmt.Sprintf("new-%d.json", index)),
		Auth: env["OPAMP_AGENT_AUTH"], ID: env["OPAMP_AGENT_INSTANCE_ID"],
		CA: env["OPAMP_TLS_CA_FILE"], Cert: env["OPAMP_TLS_CLIENT_CERT_FILE"], Key: env["OPAMP_TLS_CLIENT_KEY_FILE"], ServerName: env["OPAMP_TLS_SERVER_NAME"],
		CustomFile: env["CUSTOM_OTELCOL_CONFIG_FILE"], Args: env["OTEL_AGENT_FEATURE_GATE_ARG"], InsecureSkipVerify: env["OPAMP_TLS_INSECURE_SKIP_VERIFY"] == "true",
		Managed:      (env["CLICKSEC_AGENT_ROLE"] == "edge" || env["CLICKSEC_AGENT_ROLE"] == "gateway") && env["OPAMP_AGENT_CONNECTION_SETTINGS"] != "false",
		Certificates: env["OPAMP_AGENT_CERTIFICATES"] == "true",
	}
	if err := os.WriteFile(fixture.OldPath, old, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fixture.NewPath, data, 0600); err != nil {
		t.Fatal(err)
	}
	return fixture
}

// Compiled only by the test in the exact supervisor module, not shipped or
// imported by the standard-library production serializer. Never starts an agent.
const supervisorLoaderProgram = `package main
import (
 "encoding/json"
 "fmt"
 "os"
 "reflect"
 "github.com/open-telemetry/opentelemetry-collector-contrib/cmd/opampsupervisor/supervisor/config"
 "github.com/open-telemetry/opentelemetry-collector-contrib/cmd/opampsupervisor/supervisor/telemetry"
 "go.uber.org/zap"
 "go.uber.org/zap/zapcore"
)
type fixture struct { OldPath, NewPath, Auth, ID string; CA, Cert, Key, ServerName, CustomFile, Args string; Managed, Certificates, InsecureSkipVerify bool }
func check(index int, f fixture) error {
 old, err := config.Load(f.OldPath); if err != nil { return fmt.Errorf("old projection load failed") }
 next, err := config.Load(f.NewPath); if err != nil { return fmt.Errorf("new projection load failed") }
 if !reflect.DeepEqual(old.Telemetry.Logs.OutputPaths, []string{"stdout"}) || !reflect.DeepEqual(next.Telemetry.Logs.OutputPaths, []string{"stderr"}) { return fmt.Errorf("output path contract failed") }
 if next.Telemetry.Logs.Level != zapcore.InfoLevel || next.Agent.PassthroughLogs || next.Agent.Executable != "/otelcontribcol" { return fmt.Errorf("defaults changed") }
 if next.Agent.InstanceID != f.ID || next.Server.Headers.Get("Authorization") != f.Auth || next.Capabilities.AcceptsOpAMPConnectionSettings != f.Managed || next.ClicksecCertificates != f.Certificates { return fmt.Errorf("identity/auth/capabilities changed") }
 if next.Server.TLS.CAFile != f.CA || next.Server.TLS.CertFile != f.Cert || next.Server.TLS.KeyFile != f.Key || next.Server.TLS.ServerName != f.ServerName || next.Server.TLS.InsecureSkipVerify != f.InsecureSkipVerify { return fmt.Errorf("literal TLS fields changed") }
 wantFiles := []string{"/etc/otelcol-contrib/config.yaml"}; if f.CustomFile != "" { wantFiles = append(wantFiles, f.CustomFile) }
 if !reflect.DeepEqual(next.Agent.ConfigFiles, wantFiles) || (f.Args != "" && !reflect.DeepEqual(next.Agent.Arguments, []string{f.Args})) || (f.Args == "" && len(next.Agent.Arguments) != 0) { return fmt.Errorf("literal file/argument fields changed") }
 logger, err := telemetry.NewLogger(next.Telemetry.Logs); if err != nil { return fmt.Errorf("logger construction failed") }
 if logger.Core().Enabled(zapcore.DebugLevel) || !logger.Core().Enabled(zapcore.InfoLevel) { return fmt.Errorf("logger level changed") }
 logger.Debug("clicksec-supervisor-debug-must-not-appear")
 logger.Info("clicksec-supervisor-logging-sentinel", zap.Int("case", index))
 parity := next; parity.Telemetry.Logs.OutputPaths = old.Telemetry.Logs.OutputPaths
 if !reflect.DeepEqual(old, parity) { return fmt.Errorf("non-output-path projection drift") }
 return nil
}
func main() {
 if len(os.Args) != 2 { fmt.Fprintln(os.Stderr, "missing fixture input"); os.Exit(1) }
 data, err := os.ReadFile(os.Args[1]); if err != nil { fmt.Fprintln(os.Stderr, "fixture input unavailable"); os.Exit(1) }
 var fixtures []fixture; if json.Unmarshal(data, &fixtures) != nil || len(fixtures) == 0 { fmt.Fprintln(os.Stderr, "fixture input invalid"); os.Exit(1) }
 for i, f := range fixtures { if err := check(i, f); err != nil { fmt.Fprintf(os.Stderr, "case %d: %v\n", i, err); os.Exit(1) } }
 json.NewEncoder(os.Stdout).Encode(map[string]any{"Cases": len(fixtures), "Logger": "stderr", "Level": "info"})
}
`

func TestCertificateOptInRequiresManagedVerifiedTLS(t *testing.T) {
	for _, env := range []map[string]string{
		{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_SERVER_URL": "http://opamp.example", "OPAMP_AGENT_CERTIFICATES": "true"},
		{"CLICKSEC_AGENT_ROLE": "gateway", "OPAMP_SERVER_URL": "https://opamp.example", "OPAMP_AGENT_CERTIFICATES": "true", "OPAMP_TLS_INSECURE_SKIP_VERIFY": "true"},
		{"OPAMP_SERVER_URL": "https://opamp.example", "OPAMP_AGENT_CERTIFICATES": "true"},
		{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_SERVER_URL": "https://opamp.example", "OPAMP_AGENT_CERTIFICATES": "true", "OPAMP_AGENT_CONNECTION_SETTINGS": "false"},
		{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_AGENT_CERTIFICATES": "yes"},
		{"CLICKSEC_AGENT_ROLE": "edge", "OPAMP_AGENT_CONNECTION_SETTINGS": "1"},
	} {
		if _, err := renderConfig(func(key string) string { return env[key] }); err == nil {
			t.Fatal("accepted unsafe certificate/connection opt-in", env)
		}
	}
}
