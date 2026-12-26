package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func installerFixture(t *testing.T) (string, string, []byte) {
	t.Helper()
	cache, err := exec.Command("go", "env", "GOMODCACHE").Output()
	if err != nil {
		t.Fatal(err)
	}
	upstream := func(name string) []byte {
		body, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(cache)), exporterModule+"@v0.167.0", name))
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	original, config := upstream("factory.go"), upstream("config.go")
	root := t.TempDir()
	source := filepath.Join(root, "clickhouseexporter@v0.167.0")
	output := filepath.Join(root, "copied")
	for _, path := range []string{source, output} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(path, "go.mod"), []byte("module "+exporterModule+"\n\ngo 1.25.0\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	mustInstaller(t, os.WriteFile(filepath.Join(source, "factory.go"), original, 0444))
	mustInstaller(t, os.WriteFile(filepath.Join(source, "config.go"), config, 0444))
	mustInstaller(t, os.WriteFile(filepath.Join(output, "config.go"), config, 0600))
	// A copied factory need not share the upstream digest. Known integration
	// edits must survive; only the two final registration hooks may change.
	copied := append(append([]byte(nil), original...), []byte("\n// Another local change remains untouched.\n")...)
	if err := os.WriteFile(filepath.Join(output, "factory.go"), copied, 0600); err != nil {
		t.Fatal(err)
	}
	return source, output, copied
}

func TestInstallOnlyChangesFinalRegistrations(t *testing.T) {
	source, output, before := installerFixture(t)
	original, _ := os.ReadFile(filepath.Join(source, "factory.go"))
	if err := install(source, output); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(filepath.Join(output, "factory.go"))
	if err != nil {
		t.Fatal(err)
	}
	expected := strings.Replace(string(before), "exporter.WithLogs(createLogsExporter,", "exporter.WithLogs(createStandardJSONLogsExporter,", 1)
	expected = strings.Replace(expected, "exporter.WithTraces(createTracesExporter,", "exporter.WithTraces(createStandardJSONTracesExporter,", 1)
	if string(after) != expected {
		t.Fatal("installer changed more than the final logs/traces registrations")
	}
	// In config.go only the queue default changes, and the import it needed.
	config, err := os.ReadFile(filepath.Join(source, "config.go"))
	mustInstaller(t, err)
	changed, err := os.ReadFile(filepath.Join(output, "config.go"))
	mustInstaller(t, err)
	expected = strings.Replace(string(config), queueDefault, queueDefaultRestored, 1)
	expected = strings.Replace(expected, "\t\""+exporterModule+"/internal/metadata\"\n", "", 1)
	if string(changed) != expected || expected == string(config) {
		t.Fatal("installer changed more than the queue default")
	}
	for _, name := range []string{"clicksec_standard_json.go", "clicksec_standard_json_test.go", "clicksec_queue_default_test.go"} {
		if _, err := os.Stat(filepath.Join(output, name)); err != nil {
			t.Fatal(err)
		}
	}
	if err := install(source, output); err == nil {
		t.Fatal("installer must refuse repeated installation")
	}
	stillOriginal, _ := os.ReadFile(filepath.Join(source, "factory.go"))
	if !bytes.Equal(original, stillOriginal) {
		t.Fatal("installer mutated cached source")
	}
}

func TestInstallerRefusesBeforeAnyWrite(t *testing.T) {
	cases := []struct {
		name  string
		alter func(t *testing.T, source, output string) (string, string)
	}{
		{"wrong-version", func(t *testing.T, source, output string) (string, string) {
			wrong := strings.Replace(source, "v0.167.0", "v0.155.0", 1)
			mustInstaller(t, os.Rename(source, wrong))
			return wrong, output
		}},
		{"wrong-hash", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(source, "factory.go")
			mustInstaller(t, os.Chmod(path, 0600))
			mustInstaller(t, os.WriteFile(path, []byte("package changed\n"), 0600))
			return source, output
		}},
		{"wrong-config-hash", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(source, "config.go")
			mustInstaller(t, os.Chmod(path, 0600))
			mustInstaller(t, os.WriteFile(path, []byte("package changed\n"), 0600))
			return source, output
		}},
		{"changed-queue-default", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(output, "config.go")
			body, err := os.ReadFile(path)
			mustInstaller(t, err)
			mustInstaller(t, os.WriteFile(path, bytes.ReplaceAll(body, []byte("NewDefaultSendingQueueConfig"), []byte("NewOtherQueueConfig")), 0600))
			return source, output
		}},
		{"new-use-of-metadata", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(output, "config.go")
			body, err := os.ReadFile(path)
			mustInstaller(t, err)
			mustInstaller(t, os.WriteFile(path, append(body, []byte("\nvar _ = metadata.Type\n")...), 0600))
			return source, output
		}},
		{"missing-hook", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(output, "factory.go")
			body, err := os.ReadFile(path)
			mustInstaller(t, err)
			body = bytes.ReplaceAll(body, []byte("WithTraces(createTracesExporter,"), []byte("WithTraces(changed,"))
			mustInstaller(t, os.WriteFile(path, body, 0600))
			return source, output
		}},
		{"duplicate-hook", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(output, "factory.go")
			body, err := os.ReadFile(path)
			mustInstaller(t, err)
			body = append(body, []byte("/*\n\t\txexporter.WithLogs(createLogsExporter, metadata.LogsStability)\n*/\n")...)
			mustInstaller(t, os.WriteFile(path, body, 0600))
			return source, output
		}},
		{"wrong-module", func(t *testing.T, source, output string) (string, string) {
			mustInstaller(t, os.WriteFile(filepath.Join(output, "go.mod"), []byte("module other\n"), 0600))
			return source, output
		}},
		{"readonly-output-mode", func(t *testing.T, source, output string) (string, string) {
			mustInstaller(t, os.Chmod(filepath.Join(output, "factory.go"), 0444))
			return source, output
		}},
		{"executable-source-mode", func(t *testing.T, source, output string) (string, string) {
			mustInstaller(t, os.Chmod(filepath.Join(source, "factory.go"), 0555))
			return source, output
		}},
		{"linked-factory", func(t *testing.T, source, output string) (string, string) {
			path := filepath.Join(output, "factory.go")
			mustInstaller(t, os.Remove(path))
			mustInstaller(t, os.Symlink(filepath.Join(source, "factory.go"), path))
			return source, output
		}},
		{"linked-output", func(t *testing.T, source, output string) (string, string) {
			link := output + "-link"
			mustInstaller(t, os.Symlink(output, link))
			return source, link
		}},
		{"cache-output", func(t *testing.T, source, output string) (string, string) { return source, source }},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			source, output, _ := installerFixture(t)
			source, output = test.alter(t, source, output)
			beforeSource, _ := os.ReadFile(filepath.Join(source, "factory.go"))
			beforeOutput, _ := os.ReadFile(filepath.Join(output, "factory.go"))
			beforeConfig, _ := os.ReadFile(filepath.Join(output, "config.go"))
			if err := install(source, output); err == nil {
				t.Fatal("installer accepted changed input")
			}
			afterSource, _ := os.ReadFile(filepath.Join(source, "factory.go"))
			afterOutput, _ := os.ReadFile(filepath.Join(output, "factory.go"))
			afterConfig, _ := os.ReadFile(filepath.Join(output, "config.go"))
			if !bytes.Equal(beforeSource, afterSource) || !bytes.Equal(beforeOutput, afterOutput) || !bytes.Equal(beforeConfig, afterConfig) {
				t.Fatal("refused installer mutated an existing file")
			}
			for _, name := range []string{"clicksec_standard_json.go", "clicksec_standard_json_test.go", "clicksec_queue_default_test.go"} {
				if _, err := os.Lstat(filepath.Join(output, name)); !os.IsNotExist(err) {
					t.Fatal("refused installer added a helper")
				}
			}
		})
	}
}

func mustInstaller(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
