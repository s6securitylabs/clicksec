package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const pinnedOCBMain = `package main
func main() {
	info := component.BuildInfo{
		Command: "otelcol-hyperdx",
		Description: "HyperDX OpenTelemetry Collector",
		Version: "0.167.0",
	}
	set := otelcol.CollectorSettings{
		BuildInfo: info,
		Factories: components,
		ConfigProviderSettings: otelcol.ConfigProviderSettings{},
	}
	if err := run(set); err != nil {
		os.Exit(1)
	}
}`

func TestInstall(t *testing.T) {
	for _, test := range []struct {
		name     string
		template string
		valid    bool
	}{
		{
			name:     "OCB settings",
			template: pinnedOCBMain,
			valid:    true,
		},
		{name: "changed upstream template", template: "package main", valid: false},
		{
			name: "unrelated settings decoy",
			template: `package main
func decoy() { settings := otelcol.CollectorSettings{Factories: components, ConfigProviderSettings: otelcol.ConfigProviderSettings{}}; _ = settings }
func actualSettings() otelcol.CollectorSettings { return otelcol.CollectorSettings{} }
func main() { set := actualSettings(); run(set) }`,
			valid: false,
		},
		{
			name: "guarded run decoy before actual launch",
			template: `package main
func main() {
	guardedDecoy := otelcol.CollectorSettings{Factories: decoyFactories, ConfigProviderSettings: decoyProvider}
	run(guardedDecoy)
	actual := otelcol.CollectorSettings{Factories: actualFactories, ConfigProviderSettings: actualProvider}
	launchCollector(actual)
}`,
			valid: false,
		},
		{
			name: "additional launch of guarded settings",
			template: strings.Replace(
				pinnedOCBMain,
				"\tif err := run(set); err != nil {",
				"\tlaunchCollector(set)\n\tif err := run(set); err != nil {",
				1,
			),
			valid: false,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			source := t.TempDir()
			output := t.TempDir()
			os.WriteFile(filepath.Join(source, "guard.go"), []byte("package clicksecguard\n"), 0600)
			os.WriteFile(filepath.Join(source, "guard_test.go"), []byte("package clicksecguard\n"), 0600)
			os.WriteFile(filepath.Join(source, "resolver_test.go"), []byte("package clicksecguard\n"), 0600)
			os.WriteFile(filepath.Join(output, "main.go"), []byte(test.template), 0600)
			err := install(source, output)
			if test.valid {
				if err != nil {
					t.Fatal(err)
				}
				data, _ := os.ReadFile(filepath.Join(output, "main.go"))
				if !strings.Contains(string(data), "clicksecGuardFactories(components)") || !strings.Contains(string(data), "clicksecGuardConfigProvider(") {
					t.Fatal(string(data))
				}
			} else if err == nil {
				t.Fatal("changed template accepted")
			}
		})
	}
}

func TestInstallAddsGuardModuleMetadata(t *testing.T) {
	source := t.TempDir()
	output := t.TempDir()
	for _, name := range []string{"guard.go", "guard_test.go", "resolver_test.go"} {
		if err := os.WriteFile(filepath.Join(source, name), []byte("package clicksecguard\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(output, "main.go"), []byte(pinnedOCBMain), 0600); err != nil {
		t.Fatal(err)
	}
	if err := install(source, output); err != nil {
		t.Fatal(err)
	}

	data, err := os.ReadFile(filepath.Join(output, "clicksec_guard_wiring.go"))
	if err != nil {
		t.Fatal(err)
	}
	const expected = `factories.ExtensionModules[factory.Type()] = "github.com/hyperdxio/hyperdx/packages/otel-collector/extension/clicksecguard v0.0.0"`
	if !strings.Contains(string(data), expected) {
		t.Fatalf("generated wiring is missing guard module metadata:\n%s", data)
	}
}
