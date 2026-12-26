package main

import (
	"bytes"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

var supervisorFixtureSource = flag.String("supervisor-source", "", "original pinned supervisor module containing supervisor/supervisor_test.go")

func supervisorTestFixture(t *testing.T) (string, []byte) {
	t.Helper()
	if *supervisorFixtureSource == "" {
		t.Fatal("provide -supervisor-source pointing to the original pinned module; tests never skip missing fixtures")
	}
	body, err := os.ReadFile(filepath.Join(*supervisorFixtureSource, "supervisor", "supervisor_test.go"))
	if err != nil {
		t.Fatal(err)
	}
	module := t.TempDir()
	if err := os.Mkdir(filepath.Join(module, "supervisor"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(module, "supervisor", "supervisor_test.go"), body, 0600); err != nil {
		t.Fatal(err)
	}
	// Sentinel production/dependency files prove the installer writes only tests.
	for _, name := range []string{"go.mod", "go.sum", "supervisor/supervisor.go", "supervisor/config.go"} {
		if err := os.WriteFile(filepath.Join(module, name), []byte("untouched "+name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return module, body
}

func TestInstallSupervisorTestsChangesOnlyReviewedParts(t *testing.T) {
	if len(supervisorTestAssertions) != 3 {
		t.Fatal("installer must change exactly the three reviewed assertions")
	}
	module, before := supervisorTestFixture(t)
	if err := installSupervisorTests(module); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(filepath.Join(module, "supervisor", "supervisor_test.go"))
	if err != nil {
		t.Fatal(err)
	}
	expected := string(before)
	for _, assertion := range supervisorTestAssertions {
		expected = strings.Replace(expected, assertion[0], assertion[1], 1)
		if strings.Count(string(after), assertion[1]) != 1 {
			t.Fatal("semantic assertion was not installed exactly once")
		}
	}
	for _, replacement := range supervisorHealthReplacements {
		expected = strings.Replace(expected, replacement[0], replacement[1], 1)
	}
	before1, rest, _ := strings.Cut(expected, replacedHandlerTestStart)
	_, after1, _ := strings.Cut(rest, replacedHandlerTestEnd)
	expected = before1 + replacedHandlerTestEnd + after1
	expected = strings.Replace(expected, replacedHandlerTestImport, "", 1)
	if string(after) != expected {
		t.Fatal("installer changed more than the reviewed parts")
	}
	for _, untouchedAssertion := range []string{
		"require.Equal(t, expectedAgentDescription, mc.AgentDescription())",
		"require.Equal(t, incomingAgentDescription, s.agentDescription.Load())",
	} {
		if strings.Count(string(after), untouchedAssertion) != strings.Count(string(before), untouchedAssertion) {
			t.Fatal("installer changed another agent description assertion")
		}
	}
	for _, name := range []string{"go.mod", "go.sum", "supervisor/supervisor.go", "supervisor/config.go"} {
		body, err := os.ReadFile(filepath.Join(module, name))
		if err != nil || string(body) != "untouched "+name {
			t.Fatal("installer changed production or dependency source")
		}
	}
	if err := installSupervisorTests(module); err == nil {
		t.Fatal("installer must refuse already-patched test source")
	}
	stillAfter, _ := os.ReadFile(filepath.Join(module, "supervisor", "supervisor_test.go"))
	if !bytes.Equal(after, stillAfter) {
		t.Fatal("repeated refused installation mutated source")
	}
}

func TestTransformSupervisorTestsRefusesChangedHooks(t *testing.T) {
	_, source := supervisorTestFixture(t)
	hooks := append([][2]string{{replacedHandlerTestStart}, {replacedHandlerTestEnd}}, supervisorTestAssertions...)
	hooks = append(hooks, supervisorHealthReplacements...)
	for _, assertion := range hooks {
		for _, changed := range []string{
			strings.Replace(string(source), assertion[0], "require.True(t, false)", 1),
			string(source) + "\n/* " + assertion[0] + " */\n",
		} {
			if _, err := transformSupervisorTests(changed); err == nil {
				t.Fatal("transform accepted missing or duplicate hook")
			}
		}
	}
}

func TestInstallSupervisorTestsRefusesBeforeWriting(t *testing.T) {
	cases := []struct {
		name  string
		alter func(t *testing.T, module string) string
	}{
		{"wrong-hash", func(t *testing.T, module string) string {
			path := filepath.Join(module, "supervisor", "supervisor_test.go")
			body, err := os.ReadFile(path)
			supervisorMust(t, err)
			supervisorMust(t, os.WriteFile(path, append(body, '\n'), 0600))
			return module
		}},
		{"wrong-hook", func(t *testing.T, module string) string {
			path := filepath.Join(module, "supervisor", "supervisor_test.go")
			body, err := os.ReadFile(path)
			supervisorMust(t, err)
			body = bytes.Replace(body, []byte(supervisorTestAssertions[0][0]), []byte("require.True(t, false)"), 1)
			supervisorMust(t, os.WriteFile(path, body, 0600))
			return module
		}},
		{"readonly", func(t *testing.T, module string) string {
			supervisorMust(t, os.Chmod(filepath.Join(module, "supervisor", "supervisor_test.go"), 0444))
			return module
		}},
		{"executable", func(t *testing.T, module string) string {
			supervisorMust(t, os.Chmod(filepath.Join(module, "supervisor", "supervisor_test.go"), 0700))
			return module
		}},
		{"linked-file", func(t *testing.T, module string) string {
			path := filepath.Join(module, "supervisor", "supervisor_test.go")
			supervisorMust(t, os.Rename(path, path+".original"))
			supervisorMust(t, os.Symlink(path+".original", path))
			return module
		}},
		{"linked-directory", func(t *testing.T, module string) string {
			path := filepath.Join(module, "supervisor")
			supervisorMust(t, os.Rename(path, path+"-original"))
			supervisorMust(t, os.Symlink(path+"-original", path))
			return module
		}},
		{"linked-root", func(t *testing.T, module string) string {
			link := module + "-link"
			supervisorMust(t, os.Symlink(module, link))
			t.Cleanup(func() { _ = os.Remove(link) })
			return link
		}},
	}
	for _, test := range cases {
		t.Run(test.name, func(t *testing.T) {
			module, _ := supervisorTestFixture(t)
			module = test.alter(t, module)
			path := filepath.Join(module, "supervisor", "supervisor_test.go")
			before, err := os.ReadFile(path)
			supervisorMust(t, err)
			if err := installSupervisorTests(module); err == nil {
				t.Fatal("installer accepted changed input")
			}
			after, err := os.ReadFile(path)
			supervisorMust(t, err)
			if !bytes.Equal(before, after) {
				t.Fatal("refused installer mutated source")
			}
		})
	}
}

func supervisorMust(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
