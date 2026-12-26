// install adds a bounded connection/CSR patch to the exact maintained supervisor.
// It does not modify the pinned dependency graph or accept a changed upstream.
package main

import (
	"crypto/sha256"
	"fmt"
	"go/format"
	"os"
	"path/filepath"
	"strings"
)

func replaceOne(source, before, after string) (string, error) {
	if strings.Count(source, before) != 1 {
		return "", fmt.Errorf("pinned supervisor integration hook changed")
	}
	return strings.Replace(source, before, after, 1), nil
}

func patchedSupervisor(source string) (string, error) {
	start := strings.Index(source, "func (s *Supervisor) onOpampConnectionSettings(")
	end := strings.Index(source, "func (s *Supervisor) addSpecialConfigFiles()")
	if start < 0 || end <= start {
		return "", fmt.Errorf("pinned connection handler changed")
	}
	source = source[:start] + `func (s *Supervisor) onOpampConnectionSettings(ctx context.Context, settings *protobufs.OpAMPConnectionSettings) error {
	return s.clicksecAcceptConnection(ctx, settings)
}

` + source[end:]
	replacements := [][2]string{
		{"\t\"go.opentelemetry.io/collector/config/configopaque\"\n", ""},
		{"\t\"go.opentelemetry.io/collector/config/configtls\"\n", ""},
		{"type Supervisor struct {", `type Supervisor struct {
	clicksecConnectionMu sync.Mutex
	clicksecWorkerMu sync.Mutex
	clicksecWorkers sync.WaitGroup
	clicksecStopping bool`},
		{"clicksecStopping bool", "clicksecStopping bool\nclicksecRecovery *clicksecStoredConnection"},
		{"clicksecRecovery *clicksecStoredConnection", `clicksecRecovery *clicksecStoredConnection
 clicksecRootState clicksecRootPersisted
 clicksecRootRequested atomic.Pointer[clicksecRootControl]
 clicksecRootPublished atomic.Pointer[clicksecRootReceipt]
 clicksecRootProof atomic.Pointer[clicksecRootClientProof]`},
		{"if s.config.Capabilities.AcceptsPackages {", `if err = s.loadClicksecConnection(); err != nil { return err }
	if s.config.Capabilities.AcceptsPackages {`},
		{"func (s *Supervisor) startOpAMPClient() error {", `func (s *Supervisor) startOpAMPClient() error {
 s.clicksecConnectionMu.Lock()
 defer s.clicksecConnectionMu.Unlock()
 return s.startOpAMPClientConfirmed(nil)
}
func (s *Supervisor) startOpAMPClientConfirmed(confirmation chan<- struct{}) error {
 s.clicksecRootPublished.Store(nil)`},
		{"opampClient client.OpAMPClient", `opampClient client.OpAMPClient // Immutable constructor seed used by maintained unit fixtures.
 clicksecClient clicksecClientSlot[client.OpAMPClient]`},
		{"s.opampClient = client.NewWebSocket(logger)", "s.clicksecClient.Store(client.NewWebSocket(logger))"},
		{"s.opampClient = client.NewHTTP(logger)", "s.clicksecClient.Store(client.NewHTTP(logger))"},
		{"settings := types.StartSettings{", `proof := &clicksecRootClientProof{secure: (parsedURL.Scheme == "https" || parsedURL.Scheme == "wss") && tlsConfig != nil && !tlsConfig.InsecureSkipVerify && !s.config.Server.TLS.Insecure}
 s.clicksecRootProof.Store(proof)
 pair := &clicksecRootOfferPair{}
 settings := types.StartSettings{`},
		{"OnConnect: s.onConnect,", `OnConnect: func(ctx context.Context) {
				if s.clicksecRootProof.Load() != proof { return }
				proof.connected.Store(true)
				if confirmation != nil { select { case confirmation <- struct{}{}: default: } }
				if confirmation == nil || proof.allowReceipt.Load() { s.clicksecRunWorker(func() { s.clicksecReplayRootReceipt(proof) }) }
				s.onConnect(ctx)
			},`},
		{"OnMessage: s.onMessage,", `OnMessage: func(ctx context.Context, message *types.MessageData) {
 if s.clicksecRootProof.Load() != proof || message == nil { pair.capture(nil); return }
 pair.capture(message.OfferedConnectionsSettingsHash)
 s.onMessage(ctx, message)
},`},
		{"OnConnectFailed: func(_ context.Context, err error) {", "OnConnectFailed: func(_ context.Context, err error) {\n s.clicksecRootConnectionFailed(proof)"},
		{"//nolint:errcheck\n\t\t\t\tgo s.onOpampConnectionSettings(ctx, settings)\n\t\t\t\treturn nil", "return s.clicksecAcceptOfferedConnection(ctx, settings, pair.consume(), proof)"},
		{"supportedCapabilities := s.config.Capabilities.SupportedCapabilities()", "supportedCapabilities := s.config.Capabilities.SupportedCapabilities()\n supportedCapabilities &^= protobufs.AgentCapabilities_AgentCapabilities_ReportsConnectionSettingsStatus"},
		{"func (s *Supervisor) stopOpAMPClient() error {", "func (s *Supervisor) stopOpAMPClient() error {\n s.clicksecRootPublished.Store(nil)\n s.clicksecRootProof.Store(nil)"},
		{"func (s *Supervisor) onConnect(ctx context.Context) {", `func (s *Supervisor) onConnect(ctx context.Context) {
	s.clicksecRunWorker(s.clicksecRequestCertificate)`},
		{"close(s.doneChan)", "close(s.doneChan)\n\ts.clicksecStopWorkers()"},
		{"func (s *Supervisor) startOpAMP() error {", `func (s *Supervisor) startOpAMP() error {
	s.clicksecRunWorker(s.clicksecCertificateLoop)`},
		{"if err := s.startOpAMPClient(); err != nil {\n\t\treturn err\n\t}\n\n\tif err := s.startOpAMPServer();", "if err := s.clicksecRecoverConnection(); err != nil {\n\t\treturn err\n\t}\n\n\tif err := s.startOpAMPServer();"},
	}
	var err error
	for _, replacement := range replacements {
		source, err = replaceOne(source, replacement[0], replacement[1])
		if err != nil {
			return "", err
		}
	}
	if strings.Count(source, "s.opampClient.SetAgentDescription(ad)") != 2 {
		return "", fmt.Errorf("pinned agent description integration hook changed")
	}
	source = strings.ReplaceAll(source, "s.opampClient.SetAgentDescription(ad)", "s.opampClient.SetAgentDescription(s.clicksecRootDescription(ad))")
	source, err = replaceOne(source, "s.opampClient.SetAgentDescription(s.agentDescription.Load().(*protobufs.AgentDescription))", "s.opampClient.SetAgentDescription(s.clicksecRootDescription(s.agentDescription.Load().(*protobufs.AgentDescription)))")
	if err != nil {
		return "", err
	}
	source = strings.ReplaceAll(source, "s.opampClient", "s.clicksecOpAMPClient()")
	source += `
func (s *Supervisor) clicksecOpAMPClient() client.OpAMPClient {
 if current := s.clicksecClient.Load(); current != nil { return current }
 // This seed is initialized only in maintained constructor fixtures. All
 // production replacement publishes through the atomic slot, never this field.
 return s.opampClient
}
`
	return source, nil
}

func pinnedRead(file, expected string) ([]byte, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	if fmt.Sprintf("%x", sha256.Sum256(data)) != expected {
		return nil, fmt.Errorf("pinned supervisor source checksum changed: %s", filepath.Base(file))
	}
	return data, nil
}

func install(patch, module string) error {
	file := filepath.Join(module, "supervisor", "supervisor.go")
	data, err := pinnedRead(file, "366e83029c7682a3b9f4a2051322642dd9c4e11c574e5203c500b7fef9bf306d")
	if err != nil {
		return err
	}
	configFile := filepath.Join(module, "supervisor", "config", "config.go")
	configuration, err := pinnedRead(configFile, "a7677cd64499944c25d5a9cb1dad958e9e24a6e37dad16850707b49161a743a4")
	if err != nil {
		return err
	}
	source, err := patchedSupervisor(string(data))
	if err != nil {
		return err
	}
	configurationText, err := replaceOne(string(configuration), "type Supervisor struct {", "type Supervisor struct {\n ClicksecCertificates bool `mapstructure:\"clicksec_certificates\"`")
	if err != nil {
		return err
	}
	outputs := map[string][]byte{file: []byte(source), configFile: []byte(configurationText)}
	// Maintained connection E2E fixtures must satisfy the same production private
	// storage boundary; change their owned t.TempDir, never relax the runtime rule.
	e2eFile := filepath.Join(module, "e2e_test.go")
	e2e, err := pinnedRead(e2eFile, "2d1db8acbefd934a75b37d71e4e30091e562985e487fde6def93b19f65898427")
	if err != nil {
		return err
	}
	e2eSource, err := replaceOne(string(e2e), "func newSupervisorFromConfigFileWithObservedLogs(t *testing.T, path string) (*supervisor.Supervisor, *config.Supervisor, *observer.ObservedLogs) {\n\tcfg, err := config.Load(path)\n\trequire.NoError(t, err)", "func newSupervisorFromConfigFileWithObservedLogs(t *testing.T, path string) (*supervisor.Supervisor, *config.Supervisor, *observer.ObservedLogs) {\n\tcfg, err := config.Load(path)\n\trequire.NoError(t, err)\n\trequire.NoError(t, os.Chmod(cfg.Storage.Directory, 0700))")
	if err != nil {
		return err
	}
	outputs[e2eFile] = []byte(e2eSource)
	for _, leaf := range []string{"connection_state.go", "certificate_request.go", "connection_state_test.go", "certificate_request_test.go", "connection_bounds.go", "connection_bounds_test.go", "connection_client.go", "connection_client_test.go", "connection_adapter.go.txt", "connection_recovery.go.txt", "connection_recovery_test.go.txt", "certificate_adapter.go.txt", "root_rollover.go", "root_rollover_test.go"} {
		contents, err := os.ReadFile(filepath.Join(patch, leaf))
		if err != nil {
			return err
		}
		outputs[filepath.Join(module, "supervisor", "clicksec_"+strings.TrimSuffix(leaf, ".txt"))] = []byte(strings.ReplaceAll(string(contents), "s.opampClient", "s.clicksecOpAMPClient()"))
	}
	// Validate all hooks and files before any mutation; format errors refuse installation.
	for destination, contents := range outputs {
		formatted, err := format.Source(contents)
		if err != nil {
			return fmt.Errorf("invalid supervisor patch source: %w", err)
		}
		outputs[destination] = formatted
	}
	for destination, contents := range outputs {
		if err := os.WriteFile(destination, contents, 0600); err != nil {
			return err
		}
	}
	return nil
}

func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: install PATCH_DIR PINNED_SUPERVISOR_MODULE")
		os.Exit(2)
	}
	if err := install(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
