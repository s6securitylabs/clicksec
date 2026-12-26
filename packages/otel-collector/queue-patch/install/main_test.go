package main

import (
	"crypto/sha256"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPinnedReadRejectsChangedSource(t *testing.T) {
	path := filepath.Join(t.TempDir(), "source.go")
	if err := os.WriteFile(path, []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := pinnedRead(path, sourceHash); err == nil {
		t.Fatal("changed source accepted")
	}
}

func TestReplaceOneRejectsMissingAndDuplicateHook(t *testing.T) {
	for _, source := range []string{"unrelated", "hook hook"} {
		if _, err := replaceOne(source, "hook", "new"); err == nil {
			t.Fatal("invalid integration hook accepted")
		}
	}
}

func installerFixture(t *testing.T) (patch, module, output string) {
	t.Helper()
	upstream := os.Getenv("CLICKSEC_EXPORTERHELPER_SOURCE")
	if upstream == "" {
		t.Skip("set CLICKSEC_EXPORTERHELPER_SOURCE to test exact pinned module installation")
	}
	root := t.TempDir()
	patch = filepath.Join(root, "patch")
	module = filepath.Join(root, "exporterhelper@"+version)
	output = filepath.Join(root, "exporterhelper")
	if err := os.MkdirAll(filepath.Join(module, "internal", "queue"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(patch, 0755); err != nil {
		t.Fatal(err)
	}
	for name, hash := range map[string]string{"go.mod": modHash, "internal/queue/persistent_queue.go": sourceHash, "internal/queue/persistent_queue_test.go": testHash, "internal/queue/cond.go": condHash, "internal/queue/cond_test.go": condTestHash} {
		data, err := pinnedRead(filepath.Join(upstream, filepath.FromSlash(name)), hash)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(module, filepath.FromSlash(name)), data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"persistent_restore.go.txt", "persistent_restore_test.go.txt", "persistent_bytes.go.txt", "persistent_bytes_test.go.txt", "persistent_transitions.go.txt", "persistent_transitions_test.go.txt", "cond.go.txt", "cond_test.go.txt"} {
		data, err := os.ReadFile(filepath.Join("..", name))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(patch, name), data, 0644); err != nil {
			t.Fatal(err)
		}
	}
	return patch, module, output
}

func TestInstallerExactPinnedSource(t *testing.T) {
	patch, module, output := installerFixture(t)
	if err := install(patch, module, output); err != nil {
		t.Fatal(err)
	}
	for name, hash := range map[string]string{"go.mod": modHash, "internal/queue/persistent_queue.go": sourceHash, "internal/queue/persistent_queue_test.go": testHash, "internal/queue/cond.go": condHash, "internal/queue/cond_test.go": condTestHash} {
		if _, err := pinnedRead(filepath.Join(module, filepath.FromSlash(name)), hash); err != nil {
			t.Fatal("installer changed its input:", err)
		}
	}
	for _, name := range []string{"clicksec_persistent_restore.go", "clicksec_persistent_restore_test.go", "clicksec_persistent_bytes.go", "clicksec_persistent_bytes_test.go", "clicksec_persistent_transitions.go", "clicksec_persistent_transitions_test.go", "cond.go", "clicksec_cond_test.go"} {
		if _, err := os.Stat(filepath.Join(output, "internal", "queue", name)); err != nil {
			t.Fatal(err)
		}
	}
	mod, err := os.ReadFile(filepath.Join(output, "go.mod"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(mod), "replace ") {
		t.Fatal("isolated module retains upstream monorepo replacements")
	}
	if !strings.Contains(string(mod), "go.opentelemetry.io/collector/component v1.73.0") {
		t.Fatal("installer changed required dependency version")
	}
	installed, err := os.ReadFile(filepath.Join(output, "internal", "queue", "persistent_queue.go"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(installed), "if err := pq.initClient(ctx, storageClient); err != nil") {
		t.Fatal("startup error does not propagate")
	}
	before := sha256.Sum256(installed)
	if err := install(patch, module, output); err == nil {
		t.Fatal("existing output accepted")
	}
	installed, err = os.ReadFile(filepath.Join(output, "internal", "queue", "persistent_queue.go"))
	if err != nil {
		t.Fatal(err)
	}
	if before != sha256.Sum256(installed) {
		t.Fatal("refused reinstall modified output")
	}
}

func TestInstallerRefusesBeforePublishing(t *testing.T) {
	for _, fault := range []string{"source", "tests", "module", "condition", "condition tests", "template", "version"} {
		t.Run(fault, func(t *testing.T) {
			patch, module, output := installerFixture(t)
			var file string
			switch fault {
			case "source":
				file = filepath.Join(module, "internal", "queue", "persistent_queue.go")
			case "tests":
				file = filepath.Join(module, "internal", "queue", "persistent_queue_test.go")
			case "module":
				file = filepath.Join(module, "go.mod")
			case "condition":
				file = filepath.Join(module, "internal", "queue", "cond.go")
			case "condition tests":
				file = filepath.Join(module, "internal", "queue", "cond_test.go")
			case "template":
				file = filepath.Join(patch, "persistent_restore.go.txt")
			case "version":
				renamed := filepath.Join(filepath.Dir(module), "exporterhelper@v0.155.0")
				if err := os.Rename(module, renamed); err != nil {
					t.Fatal(err)
				}
				module = renamed
			}
			if file != "" {
				if err := os.WriteFile(file, []byte("invalid Go or changed pinned source"), 0644); err != nil {
					t.Fatal(err)
				}
			}
			if err := install(patch, module, output); err == nil {
				t.Fatal("invalid input accepted")
			}
			if _, err := os.Lstat(output); !os.IsNotExist(err) {
				t.Fatal("invalid patch published output")
			}
		})
	}
}

func TestInstallerRefusesSourceAsOutput(t *testing.T) {
	patch, module, _ := installerFixture(t)
	if err := install(patch, module, module); err == nil {
		t.Fatal("source directory accepted as output")
	}
	if err := install(patch, module, filepath.Join(module, "copy")); err == nil {
		t.Fatal("output inside module cache accepted")
	}
}
