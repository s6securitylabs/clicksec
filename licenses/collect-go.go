// Writes the licence texts of every Go module that is inside the given programs.
//
//	go run collect-go.go OUTPUT PROGRAM...
//
// The list comes from the finished programs, so it cannot name too few modules.
// A module without a licence file stops the build.
package main

import (
	"bytes"
	"debug/buildinfo"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
)

var licenceFile = regexp.MustCompile(`(?i)^(licen[sc]e|copying|notice|copyright)([-._].*)?$`)

func texts(folder string) []string {
	entries, err := os.ReadDir(folder)
	if err != nil {
		log.Fatal(err)
	}
	var found []string
	for _, entry := range entries {
		if entry.IsDir() || !licenceFile.MatchString(entry.Name()) || strings.HasSuffix(entry.Name(), ".go") {
			continue
		}
		text, err := os.ReadFile(filepath.Join(folder, entry.Name()))
		if err != nil {
			log.Fatal(err)
		}
		if text = bytes.TrimSpace(text); len(text) > 0 {
			found = append(found, string(text))
		}
	}
	return found
}

func main() {
	if len(os.Args) < 3 {
		log.Fatal("usage: collect-go OUTPUT PROGRAM...")
	}
	modules := map[string]bool{}
	for _, program := range os.Args[2:] {
		info, err := buildinfo.ReadFile(program)
		if err != nil {
			log.Fatal(err)
		}
		if info.Main.Version != "" && info.Main.Version != "(devel)" {
			log.Printf("%s is %s %s", program, info.Main.Path, info.Main.Version)
		}
		for _, module := range info.Deps {
			// A changed copy of a module keeps the licence of the original.
			if module.Replace != nil && module.Replace.Version != "" && module.Replace.Version != "(devel)" {
				module = module.Replace
			}
			// Our own modules have no version. LICENSE and NOTICE of ClickSec cover them.
			if strings.HasPrefix(module.Path, "github.com/hyperdxio/hyperdx/") {
				continue
			}
			modules[module.Path+"@"+module.Version] = true
		}
	}
	names := make([]string, 0, len(modules))
	for name := range modules {
		names = append(names, name)
	}
	sort.Strings(names)

	users := map[string][]string{}
	goLicence, err := os.ReadFile(filepath.Join(runtime.GOROOT(), "LICENSE"))
	if err != nil {
		log.Fatal(err)
	}
	users[string(bytes.TrimSpace(goLicence))] = []string{"the Go standard library, " + runtime.Version()}
	if len(names) > 0 {
		command := exec.Command("go", append([]string{"mod", "download", "-json"}, names...)...)
		command.Dir = os.TempDir()
		command.Stderr = os.Stderr
		output, err := command.Output()
		if err != nil {
			log.Fatal(err)
		}
		decoder := json.NewDecoder(bytes.NewReader(output))
		count := 0
		for {
			var module struct{ Path, Version, Dir string }
			if err := decoder.Decode(&module); err == io.EOF {
				break
			} else if err != nil {
				log.Fatal(err)
			}
			count++
			found := texts(module.Dir)
			if len(found) == 0 {
				log.Fatalf("no licence file in %s@%s", module.Path, module.Version)
			}
			for _, text := range found {
				users[text] = append(users[text], module.Path+" "+module.Version)
			}
		}
		if count != len(names) {
			log.Fatalf("%d of %d modules found", count, len(names))
		}
	}

	ordered := make([]string, 0, len(users))
	for text := range users {
		ordered = append(ordered, text)
	}
	sort.Slice(ordered, func(i, j int) bool { return users[ordered[i]][0] < users[ordered[j]][0] })
	var out strings.Builder
	fmt.Fprintf(&out, "Go modules inside %s, and their licences.\n", strings.Join(os.Args[2:], ", "))
	fmt.Fprint(&out, "The source of each module is at https://proxy.golang.org under its name and version.\n")
	for _, text := range ordered {
		fmt.Fprintf(&out, "\n%s\n%s\n\n%s\n", strings.Repeat("=", 79), strings.Join(users[text], "\n"), text)
	}
	if err := os.MkdirAll(filepath.Dir(os.Args[1]), 0o755); err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile(os.Args[1], []byte(out.String()), 0o644); err != nil {
		log.Fatal(err)
	}
	log.Printf("%d modules, %d different texts", len(names), len(ordered))
}
