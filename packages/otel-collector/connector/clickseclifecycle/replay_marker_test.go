package clickseclifecycle

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestManagedIngressRemovesCallerReplayMarkerBeforeDurableAdmission(t *testing.T) {
	ctx := context.Background()
	var delivered plog.Logs
	next, err := consumer.NewLogs(func(_ context.Context, logs plog.Logs) error {
		delivered = logs
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := identityTestConnector(t, "pipeline-a", next)
	for _, marker := range []string{"caller-one", "caller-two"} {
		logs := sharedIdentityInput()
		record := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
		record.Attributes().PutStr("clicksec.replay_command_id", marker)
		logs.MarkReadOnly()
		if err := c.ConsumeLogs(ctx, logs); err != nil {
			t.Fatal(err)
		}
		original, found := record.Attributes().Get("clicksec.replay_command_id")
		if !found || original.Str() != marker {
			t.Fatal("managed branch changed the shared caller input")
		}
		pending := c.gateway.Pending(c.config.Sinks)
		if len(pending) != 1 {
			t.Fatal("caller replay marker changed the durable event identity")
		}
		request := plogotlp.NewExportRequest()
		if err := request.UnmarshalProto(pending[0].RawOTLP); err != nil {
			t.Fatal(err)
		}
		stored := request.Logs().ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
		if _, found := stored.Attributes().Get("clicksec.replay_command_id"); found {
			t.Fatal("caller replay marker entered the durable raw anchor")
		}
	}
	if err := c.recoverPending(ctx); err != nil {
		t.Fatal(err)
	}
	if _, found := delivered.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes().Get("clicksec.replay_command_id"); found {
		t.Fatal("caller replay marker reached the managed destination")
	}
}

func TestLegacyPendingRawReplayMarkerIsRemovedOnlyAtDelivery(t *testing.T) {
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalJSON([]byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"pre-upgrade raw"},"attributes":[{"key":"clicksec.replay_command_id","value":{"stringValue":"caller-one"}},{"key":"clicksec.replay_command_id","value":{"stringValue":"caller-two"}},{"key":"user.note","value":{"stringValue":"preserved"}}]}]}]}]}`)); err != nil {
		t.Fatal(err)
	}
	raw, err := request.MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	var delivered plog.Logs
	attempts := 0
	next, err := consumer.NewLogs(func(_ context.Context, logs plog.Logs) error {
		attempts++
		if _, found := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes().Get("clicksec.replay_command_id"); found {
			t.Fatal("pre-upgrade raw replay marker reached the managed destination")
		}
		if attempts == 1 {
			return errors.New("retry old pending raw")
		}
		delivered = logs
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := identityTestConnector(t, "pipeline-a", next)
	if _, err := c.gateway.AcceptDurable(context.Background(), Event{EventID: strings.Repeat("a", 64), RawOTLP: raw}); err != nil {
		t.Fatal(err)
	}
	if len(c.gateway.Pending(c.config.Sinks)) != 1 {
		t.Fatal("legacy pending raw was not retained")
	}
	if err := c.recoverPending(context.Background()); err == nil {
		t.Fatal("first delivery unexpectedly succeeded")
	}
	pending := c.gateway.Pending(c.config.Sinks)
	if len(pending) != 1 || !bytes.Equal(pending[0].RawOTLP, raw) {
		t.Fatal("failed delivery changed the retained raw anchor")
	}
	if err := c.recoverPending(context.Background()); err != nil {
		t.Fatal(err)
	}
	if attempts != 2 {
		t.Fatal("old pending raw did not retry twice")
	}
	if _, found := delivered.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes().Get("clicksec.replay_command_id"); found {
		t.Fatal("pre-upgrade raw replay marker reached the managed destination")
	}
	if note, found := delivered.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes().Get("user.note"); !found || note.Str() != "preserved" {
		t.Fatal("ordinary pending metadata changed")
	}
}

func TestManagedIngressRemovesRepeatedCallerReplayMarkers(t *testing.T) {
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalJSON([]byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"duplicate reserved metadata"},"attributes":[{"key":"service.instance.id","value":{"stringValue":"source-a"}},{"key":"clicksec.replay_command_id","value":{"stringValue":"caller-one"}},{"key":"clicksec.replay_command_id","value":{"stringValue":"caller-two"}}]}]}]}]}`)); err != nil {
		t.Fatal(err)
	}
	next, err := consumer.NewLogs(func(_ context.Context, logs plog.Logs) error {
		if _, found := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes().Get("clicksec.replay_command_id"); found {
			t.Fatal("repeated caller replay marker survived managed ingress")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := identityTestConnector(t, "pipeline-a", next)
	if err := c.ConsumeLogs(context.Background(), request.Logs()); err != nil {
		t.Fatal(err)
	}
	if err := c.recoverPending(context.Background()); err != nil {
		t.Fatal(err)
	}
}
