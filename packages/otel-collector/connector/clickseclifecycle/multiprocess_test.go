package clickseclifecycle

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
)

const phase8CrashExit = 86

type phase8DiskStore struct{ path string }

func (s phase8DiskStore) Load(context.Context) (gatewayState, bool, error) {
	bytes, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return gatewayState{}, false, nil
	}
	if err != nil {
		return gatewayState{}, false, err
	}
	var state gatewayState
	if err := json.Unmarshal(bytes, &state); err != nil {
		return gatewayState{}, false, err
	}
	return state, true, nil
}

func (s phase8DiskStore) Commit(_ context.Context, state gatewayState) error {
	bytes, err := json.Marshal(state)
	if err != nil {
		return err
	}
	temporary := s.path + ".next"
	if err := os.WriteFile(temporary, bytes, 0o600); err != nil {
		return err
	}
	return os.Rename(temporary, s.path)
}

type phase8CrashAfterReceipt struct{}

func (phase8CrashAfterReceipt) Reach(hook Hook) {
	if hook == AfterDurableReceiptBeforeAck {
		os.Exit(phase8CrashExit)
	}
}

type phase8WorkerEvidence struct {
	GatewayID       string `json:"gatewayId"`
	Incarnation     string `json:"incarnation"`
	LastOldSequence uint64 `json:"lastOldSequence"`
	NewSequence     uint64 `json:"newSequence"`
	PendingBefore   int    `json:"pendingBefore"`
	PendingAfter    int    `json:"pendingAfter"`
}

func phase8WorkerOwner() Owner {
	return Owner{
		TeamID:      "507f1f77bcf86cd799439011",
		PipelineID:  "507f1f77bcf86cd799439012",
		GatewayID:   os.Getenv("CLICKSEC_GATEWAY_ID"),
		Incarnation: os.Getenv("CLICKSEC_GATEWAY_INCARNATION"),
	}
}

func TestPhase8GatewayWorkerProcess(t *testing.T) {
	if os.Getenv("CLICKSEC_GATEWAY_WORKER") != "1" {
		t.Skip("helper process")
	}
	ctx := context.Background()
	owner := phase8WorkerOwner()
	store := phase8DiskStore{path: os.Getenv("CLICKSEC_GATEWAY_STATE")}
	action := os.Getenv("CLICKSEC_GATEWAY_ACTION")
	hooks := Hooks(NoHooks())
	if action == "crash-after-receipt" {
		hooks = phase8CrashAfterReceipt{}
	}
	gateway, err := NewGateway(store, owner, hooks)
	if err != nil {
		t.Fatal(err)
	}
	command := SwitchCommand{CommandID: "phase8-command", FenceEpoch: 17, PriorRevision: 4}
	if action == "crash-after-receipt" {
		for index := 0; index < 3; index++ {
			if _, err := gateway.Accept(ctx, event(uint64(index+1))); err != nil {
				t.Fatal(err)
			}
		}
		_, _ = gateway.Switch(ctx, command)
		t.Fatal("worker did not crash after durable receipt")
	}
	if action != "recover" {
		t.Fatalf("unknown worker action %q", action)
	}
	receipt, found := gateway.Lookup(command.CommandID)
	if !found {
		t.Fatal("durable receipt was not found after process restart")
	}
	if err := gateway.ActivateCandidate(ctx, command.FenceEpoch); err != nil {
		t.Fatal(err)
	}
	accepted, err := gateway.AcceptDurable(ctx, event(4))
	if err != nil || accepted.Epoch != EpochNew {
		t.Fatalf("new work was not classified after recovery: %#v %v", accepted, err)
	}
	pending := gateway.Pending([]string{"primary", "archive"})
	for _, item := range pending {
		if err := gateway.MarkTerminal(ctx, item.Sequence, []string{"primary", "archive"}); err != nil {
			t.Fatal(err)
		}
	}
	evidence := phase8WorkerEvidence{
		GatewayID:       owner.GatewayID,
		Incarnation:     owner.Incarnation,
		LastOldSequence: receipt.LastOldSequence,
		NewSequence:     accepted.Sequence,
		PendingBefore:   len(pending),
		PendingAfter:    len(gateway.Pending([]string{"primary", "archive"})),
	}
	if err := json.NewEncoder(os.Stdout).Encode(evidence); err != nil {
		t.Fatal(err)
	}
}

type phase8WorkerResult struct {
	evidence phase8WorkerEvidence
	err      error
}

func runPhase8Worker(binary, state, gateway, action string) ([]byte, error) {
	command := exec.Command(binary, "-test.run=^TestPhase8GatewayWorkerProcess$")
	command.Env = append(os.Environ(),
		"CLICKSEC_GATEWAY_WORKER=1",
		"CLICKSEC_GATEWAY_ACTION="+action,
		"CLICKSEC_GATEWAY_ID="+gateway,
		"CLICKSEC_GATEWAY_INCARNATION="+gateway+"-run-1",
		"CLICKSEC_GATEWAY_STATE="+state,
	)
	return command.CombinedOutput()
}

func TestPhase8TwoGatewayProcessCrashAndRecovery(t *testing.T) {
	if os.Getenv("CLICKSEC_PHASE8_E3") != "1" {
		t.Skip("set CLICKSEC_PHASE8_E3=1 for process-level adversity")
	}
	binary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	gateways := []string{"gateway-a", "gateway-b"}

	var crashWait sync.WaitGroup
	crashErrors := make(chan error, len(gateways))
	for _, gateway := range gateways {
		gateway := gateway
		crashWait.Add(1)
		go func() {
			defer crashWait.Done()
			_, runErr := runPhase8Worker(binary, filepath.Join(root, gateway+".json"), gateway, "crash-after-receipt")
			var exitError *exec.ExitError
			if !errors.As(runErr, &exitError) || exitError.ExitCode() != phase8CrashExit {
				crashErrors <- fmt.Errorf("%s did not stop at injected boundary: %w", gateway, runErr)
			}
		}()
	}
	crashWait.Wait()
	close(crashErrors)
	for crashErr := range crashErrors {
		t.Error(crashErr)
	}
	if t.Failed() {
		return
	}

	results := make(chan phase8WorkerResult, len(gateways))
	for _, gateway := range gateways {
		gateway := gateway
		go func() {
			output, runErr := runPhase8Worker(binary, filepath.Join(root, gateway+".json"), gateway, "recover")
			var evidence phase8WorkerEvidence
			if runErr == nil {
				runErr = json.NewDecoder(bytes.NewReader(output)).Decode(&evidence)
			}
			results <- phase8WorkerResult{evidence: evidence, err: runErr}
		}()
	}
	seen := map[string]bool{}
	for range gateways {
		result := <-results
		if result.err != nil {
			t.Fatal(result.err)
		}
		if result.evidence.LastOldSequence != 3 || result.evidence.NewSequence != 4 || result.evidence.PendingBefore != 4 || result.evidence.PendingAfter != 0 {
			t.Fatalf("incomplete process recovery evidence: %#v", result.evidence)
		}
		seen[result.evidence.GatewayID] = true
	}
	if !seen["gateway-a"] || !seen["gateway-b"] {
		t.Fatalf("multiple gateway evidence incomplete: %#v", seen)
	}
}
