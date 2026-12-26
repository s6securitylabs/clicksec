// install adjusts the pinned 12e6ffeb supervisor tests. It changes no production
// code, expected messages, or dependency files:
//   - three protobuf assertions compare messages instead of runtime caches;
//   - the upstream tests of onOpampConnectionSettings are removed, because the
//     ClickSec supervisor patch replaces that function and tests its own rules;
//   - the upstream health tests replace the client directly, for the same reason.
package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"go/format"
	"os"
	"path/filepath"
	"strings"
)

const supervisorTestsSHA256 = "740a5d8a6e83a12c4e1802ff45e76c8f0abd1a7589281de5a41be7b936f50eaa"

var supervisorTestAssertions = [][2]string{
	{"require.Equal(t, expectedAgentDescription, descr)", "require.True(t, proto.Equal(expectedAgentDescription, descr))"},
	{"require.Equal(t, expectedAgentDescription, s.agentDescription.Load())", "require.True(t, proto.Equal(expectedAgentDescription, s.agentDescription.Load().(*protobufs.AgentDescription)))"},
	{"require.Equal(t, incomingAgentDescription, mc.AgentDescription())", "require.True(t, proto.Equal(incomingAgentDescription, mc.AgentDescription()))"},
}

const replacedHandlerTestImport = "\t\"go.opentelemetry.io/collector/config/configtls\"\n"
const replacedHandlerTestStart = "func TestSupervisor_onOpampConnectionSettings("
const replacedHandlerTestEnd = "func TestRemoteConfigConcurrentAccess("

// The upstream health tests offer new settings and expect the client to be
// replaced, or rolled back, before the call returns. The patched handler applies
// offers in the background and only when enabled, so do the replacement itself.
// The patch also keeps the live client in its own slot, so stop that one at the
// end. Every assertion about the health that must survive stays as upstream
// wrote it.
var supervisorHealthReplacements = [][2]string{
	{
		"\t\trequire.NoError(t, s.onOpampConnectionSettings(t.Context(), &protobufs.OpAMPConnectionSettings{\n\t\t\tDestinationEndpoint: fmt.Sprintf(\"http://127.0.0.1:%d\", freePort(t)),\n\t\t}))\n",
		"\t\trequire.NoError(t, s.stopOpAMPClient())\n\t\trequire.NoError(t, s.startOpAMPClient())\n",
	},
	{
		"\t\t\t_ = s.opampClient.Stop(stopCtx)\n\t\t})\n\n\t\treturn s, reader\n",
		"\t\t\t_ = s.clicksecOpAMPClient().Stop(stopCtx)\n\t\t})\n\n\t\treturn s, reader\n",
	},
	{
		"\t\trequire.NoError(t, s.onOpampConnectionSettings(t.Context(), &protobufs.OpAMPConnectionSettings{\n\t\t\tDestinationEndpoint: fmt.Sprintf(\"wss://127.0.0.1:%d\", freePort(t)),\n\t\t\tCertificate: &protobufs.TLSCertificate{\n\t\t\t\tCert:       []byte(\"not-a-valid-pem-certificate\"),\n\t\t\t\tPrivateKey: []byte(\"not-a-valid-pem-key\"),\n\t\t\t},\n\t\t}))\n",
		"\t\toldServer := s.config.Server\n\t\trequire.NoError(t, s.stopOpAMPClient())\n\t\ts.config.Server.Endpoint = fmt.Sprintf(\"wss://127.0.0.1:%d\", freePort(t))\n\t\ts.config.Server.TLS.CertPem = \"not-a-valid-pem-certificate\"\n\t\ts.config.Server.TLS.KeyPem = \"not-a-valid-pem-key\"\n\t\trequire.Error(t, s.startOpAMPClient())\n\t\ts.config.Server = oldServer\n\t\trequire.NoError(t, s.startOpAMPClient())\n",
	},
}

func transformSupervisorTests(source string) (string, error) {
	// proto.Equal checks the complete protobuf message, including unknown fields
	// and ordered repeated values, without comparing runtime caches or the
	// wire-equivalent nil/empty representation of repeated fields. Keep require
	// (fatal assertion semantics), all expected values, and other asserts intact.
	for _, assertion := range supervisorTestAssertions {
		if strings.Count(source, assertion[0]) != 1 {
			return "", errors.New("pinned supervisor protobuf assertion hook changed")
		}
		source = strings.Replace(source, assertion[0], assertion[1], 1)
	}
	for _, replacement := range supervisorHealthReplacements {
		if strings.Count(source, replacement[0]) != 1 {
			return "", errors.New("pinned supervisor health test hook changed")
		}
		source = strings.Replace(source, replacement[0], replacement[1], 1)
	}
	if strings.Count(source, replacedHandlerTestStart) != 1 || strings.Count(source, replacedHandlerTestEnd) != 1 {
		return "", errors.New("pinned supervisor connection test boundary changed")
	}
	start, end := strings.Index(source, replacedHandlerTestStart), strings.Index(source, replacedHandlerTestEnd)
	if end <= start {
		return "", errors.New("pinned supervisor connection test boundary changed")
	}
	source = source[:start] + source[end:]
	// Only the removed tests used this package.
	if strings.Count(source, replacedHandlerTestImport) != 1 || strings.Count(source, "configtls.") != 0 {
		return "", errors.New("pinned supervisor test imports changed")
	}
	source = strings.Replace(source, replacedHandlerTestImport, "", 1)
	if _, err := format.Source([]byte(source)); err != nil {
		return "", fmt.Errorf("invalid supervisor test source: %w", err)
	}
	return source, nil
}

func installSupervisorTests(module string) error {
	module, err := filepath.Abs(module)
	if err != nil {
		return err
	}
	resolved, err := filepath.EvalSymlinks(module)
	if err != nil || resolved != module {
		return errors.New("supervisor module must have an existing unlinked path")
	}
	info, err := os.Lstat(module)
	if err != nil || !info.IsDir() || strings.Contains(filepath.ToSlash(module), "/pkg/mod/") {
		return errors.New("supervisor module must be a real writable source copy outside the module cache")
	}
	file := filepath.Join(module, "supervisor", "supervisor_test.go")
	resolved, err = filepath.EvalSymlinks(file)
	if err != nil || resolved != file {
		return errors.New("supervisor test must have an existing unlinked path")
	}
	info, err = os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0111 != 0 || info.Mode().Perm()&0200 == 0 {
		return errors.New("supervisor test must be a regular non-executable owner-writable file")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != supervisorTestsSHA256 {
		return errors.New("pinned 12e6ffeb supervisor test fingerprint changed")
	}
	patched, err := transformSupervisorTests(string(data))
	if err != nil {
		return err
	}
	// Do not reformat the whole file: write precisely the reviewed changes.
	return os.WriteFile(file, []byte(patched), info.Mode().Perm())
}

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: install-supervisor-tests PINNED_SUPERVISOR_MODULE")
		os.Exit(2)
	}
	if err := installSupervisorTests(os.Args[1]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
