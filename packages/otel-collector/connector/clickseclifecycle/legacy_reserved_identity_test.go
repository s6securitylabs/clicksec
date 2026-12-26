package clickseclifecycle

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func assertOneAttribute(t *testing.T, attributes pcommon.Map, key, want string) {
	t.Helper()
	count := 0
	attributes.Range(func(candidate string, value pcommon.Value) bool {
		if candidate == key {
			count++
			if value.Str() != want {
				t.Errorf("%s = %q, want %q", key, value.Str(), want)
			}
		}
		return true
	})
	if count != 1 {
		t.Errorf("%s occurred %d times, want exactly one", key, count)
	}
}

func TestLegacyPendingRawRebindsReservedIdentityFromDurableAnchor(t *testing.T) {
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalJSON([]byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"pre-upgrade identity"},"attributes":[{"key":"service.instance.id","value":{"stringValue":"source-a"}},{"key":"clicksec.event_id","value":{"stringValue":"caller-id-one"}},{"key":"clicksec.event_id","value":{"stringValue":"caller-id-two"}},{"key":"clicksec.event_id_version","value":{"stringValue":"caller-version"}},{"key":"clicksec.team_id","value":{"stringValue":"foreign-team"}},{"key":"clicksec.team_id","value":{"stringValue":"second-foreign-team"}},{"key":"clicksec.replay_command_id","value":{"stringValue":"caller-command"}},{"key":"user.note","value":{"stringValue":"preserved"}}]}]}]}]}`)); err != nil {
		t.Fatal(err)
	}
	logs := request.Logs()
	identity, err := canonicalLogEventID("team-a", "pipeline-a", logs.ResourceLogs().At(0), logs.ResourceLogs().At(0).ScopeLogs().At(0), logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0))
	if err != nil {
		t.Fatal(err)
	}
	raw, err := request.MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	attempts := 0
	var delivered plog.Logs
	next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error {
		attempts++
		record := value.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
		attributes := record.Attributes()
		assertOneAttribute(t, attributes, "clicksec.event_id", identity)
		assertOneAttribute(t, attributes, "clicksec.event_id_version", eventIDVersion)
		assertOneAttribute(t, attributes, "clicksec.team_id", "team-a")
		assertOneAttribute(t, attributes, "user.note", "preserved")
		if _, found := attributes.Get("clicksec.replay_command_id"); found {
			t.Error("caller replay marker reached downstream")
		}
		if attempts == 1 {
			return errors.New("retry pending event")
		}
		delivered = value
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := identityTestConnector(t, "pipeline-a", next)
	if _, err := c.gateway.AcceptDurable(context.Background(), Event{EventID: identity, RawOTLP: raw}); err != nil {
		t.Fatal(err)
	}
	if err := c.recoverPending(context.Background()); err == nil {
		t.Fatal("first delivery unexpectedly succeeded")
	}
	pending := c.gateway.Pending(c.config.Sinks)
	if len(pending) != 1 || !bytes.Equal(pending[0].RawOTLP, raw) {
		t.Fatal("retry changed the old durable raw anchor")
	}
	if err := c.recoverPending(context.Background()); err != nil {
		t.Fatal(err)
	}
	if attempts != 2 || delivered.LogRecordCount() != 1 {
		t.Fatal("old pending event was not delivered exactly once after retry")
	}
}

func TestUnverifiedLegacyIdentityDoesNotClaimCurrentVersion(t *testing.T) {
	logs := sharedIdentityInput()
	record := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
	record.Attributes().PutStr("clicksec.event_id_version", eventIDVersion)
	raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	legacyID := strings.Repeat("a", 64)
	next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error {
		attributes := value.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Attributes()
		assertOneAttribute(t, attributes, "clicksec.event_id", legacyID)
		assertOneAttribute(t, attributes, "clicksec.team_id", "team-a")
		if _, found := attributes.Get("clicksec.event_id_version"); found {
			t.Error("unverified legacy identity claimed current canonical version")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := identityTestConnector(t, "pipeline-a", next)
	if _, err := c.gateway.AcceptDurable(context.Background(), Event{EventID: legacyID, RawOTLP: raw}); err != nil {
		t.Fatal(err)
	}
	if err := c.recoverPending(context.Background()); err != nil {
		t.Fatal(err)
	}
}
