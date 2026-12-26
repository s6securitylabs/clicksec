package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestChangedSourceRefusesBeforeMutation(t *testing.T) {
	directory := t.TempDir()
	if err := os.MkdirAll(filepath.Join(directory, "supervisor"), 0700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(directory, "supervisor", "supervisor.go")
	contents := "package supervisor\n// different upstream\n"
	if err := os.WriteFile(file, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	if err := install(t.TempDir(), directory); err == nil {
		t.Fatal("admitted different supervisor source")
	}
	got, _ := os.ReadFile(file)
	if string(got) != contents {
		t.Fatal("mutated unadmitted source")
	}
}

func TestMissingOrDuplicatedIntegrationHookFailsClosed(t *testing.T) {
	for _, input := range []string{"changed", "hook hook"} {
		if _, err := replaceOne(input, "hook", "replacement"); err == nil {
			t.Fatal("admitted changed integration hook")
		}
	}
}
