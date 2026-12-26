package clickseclifecycle

import (
	"bytes"
	"context"
	"sync"
	"testing"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func sharedIdentityInput() plog.Logs {
	logs := plog.NewLogs()
	resource := logs.ResourceLogs().AppendEmpty()
	resource.Resource().Attributes().PutStr("service.name", "shared-source")
	scope := resource.ScopeLogs().AppendEmpty()
	record := scope.LogRecords().AppendEmpty()
	record.SetTimestamp(1)
	record.SetObservedTimestamp(2)
	record.Body().SetStr("immutable shared input")
	record.Attributes().PutStr("service.instance.id", "source-a")
	record.Attributes().PutStr("clicksec.team_id", "untrusted-team")
	record.Attributes().PutStr("clicksec.event_id", "untrusted-id")
	return logs
}

func identityTestConnector(t *testing.T, pipeline string, next consumer.Logs) *logsConnector {
	t.Helper()
	gateway, err := NewGateway(NewMemoryStore(), Owner{TeamID: "team-a", PipelineID: pipeline, GatewayID: "gateway-a", Incarnation: "incarnation-a"}, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: defaultMaxPendingEvents, MaxPendingBytes: defaultMaxPendingBytes})
	if err != nil {
		t.Fatal(err)
	}
	return &logsConnector{gateway: gateway, next: next, config: Config{TeamID: "team-a", PipelineID: pipeline, Sinks: []string{"primary"}}}
}

func TestLifecycleIdentityLeavesSharedInputUntouched(t *testing.T) {
	for _, readOnly := range []bool{false, true} {
		name := "mutable"
		if readOnly {
			name = "read-only"
		}
		t.Run(name, func(t *testing.T) {
			logs := sharedIdentityInput()
			before, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
			if err != nil {
				t.Fatal(err)
			}
			if readOnly {
				logs.MarkReadOnly()
			}
			var delivered plog.Logs
			next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error { delivered = value; return nil })
			if err != nil {
				t.Fatal(err)
			}
			connector := identityTestConnector(t, "pipeline-a", next)
			if connector.Capabilities().MutatesData {
				t.Fatal("shared-input contract changed")
			}
			if err := connector.ConsumeLogs(context.Background(), logs); err != nil {
				t.Fatal(err)
			}
			if err := connector.recoverPending(context.Background()); err != nil {
				t.Fatal(err)
			}
			after, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(before, after) {
				t.Fatal("connector mutated input shared with other consumers")
			}
			record := delivered.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
			team, ok := record.Attributes().Get("clicksec.team_id")
			if !ok || team.Str() != "team-a" {
				t.Fatal("trusted tenant missing from delivered copy")
			}
			identity, ok := record.Attributes().Get("clicksec.event_id")
			if !ok || !digestPattern.MatchString(identity.Str()) {
				t.Fatal("canonical identity missing from delivered copy")
			}
		})
	}
}

func TestConcurrentLifecycleBranchesKeepIndependentIdentity(t *testing.T) {
	logs := sharedIdentityInput()
	logs.MarkReadOnly()
	delivered := make(chan plog.Logs, 2)
	failures := make(chan error, 2)
	var workers sync.WaitGroup
	for _, pipeline := range []string{"pipeline-a", "pipeline-b"} {
		next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error { delivered <- value; return nil })
		if err != nil {
			t.Fatal(err)
		}
		connector := identityTestConnector(t, pipeline, next)
		workers.Add(1)
		go func() {
			defer workers.Done()
			err := connector.ConsumeLogs(context.Background(), logs)
			if err == nil {
				err = connector.recoverPending(context.Background())
			}
			failures <- err
		}()
	}
	workers.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal(err)
		}
	}
	first := (<-delivered).ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
	second := (<-delivered).ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
	firstID, _ := first.Attributes().Get("clicksec.event_id")
	secondID, _ := second.Attributes().Get("clicksec.event_id")
	if firstID.Str() == secondID.Str() {
		t.Fatal("different pipeline branches shared an identity")
	}
	original, _ := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes().Get("clicksec.event_id")
	if original.Str() != "untrusted-id" {
		t.Fatal("branch leaked its trusted identity into shared input")
	}
}
