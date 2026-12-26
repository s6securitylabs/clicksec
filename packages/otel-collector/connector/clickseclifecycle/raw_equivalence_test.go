package clickseclifecycle

import (
	"bytes"
	"context"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func equivalenceConnector(t *testing.T) *logsConnector {
	t.Helper()
	next, err := consumer.NewLogs(func(context.Context, plog.Logs) error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return identityTestConnector(t, "pipeline-a", next)
}

func identityRecord(logs plog.Logs) plog.LogRecord {
	return logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0)
}

func TestReorderedMapsRemainOnePendingEvent(t *testing.T) {
	locations := map[string]func(plog.Logs) pcommon.Map{
		"record":   func(logs plog.Logs) pcommon.Map { return identityRecord(logs).Attributes() },
		"resource": func(logs plog.Logs) pcommon.Map { return logs.ResourceLogs().At(0).Resource().Attributes() },
		"scope": func(logs plog.Logs) pcommon.Map {
			return logs.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes()
		},
		"body": func(logs plog.Logs) pcommon.Map { return identityRecord(logs).Body().SetEmptyMap() },
		"nested": func(logs plog.Logs) pcommon.Map {
			return identityRecord(logs).Attributes().PutEmptyMap("nested").PutEmptyMap("child")
		},
		"map-in-array": func(logs plog.Logs) pcommon.Map {
			return identityRecord(logs).Body().SetEmptySlice().AppendEmpty().SetEmptyMap()
		},
	}
	for name, location := range locations {
		t.Run(name, func(t *testing.T) {
			c := equivalenceConnector(t)
			for _, keys := range [][]string{{"a", "b"}, {"b", "a"}} {
				logs := sharedIdentityInput()
				attrs := location(logs)
				for _, key := range keys {
					attrs.PutStr(key, key)
				}
				before, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
				if err != nil {
					t.Fatal(err)
				}
				logs.MarkReadOnly()
				if err := c.ConsumeLogs(context.Background(), logs); err != nil {
					t.Fatalf("map reordering rejected the same event: %v", err)
				}
				after, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(before, after) {
					t.Fatal("normalization changed shared input")
				}
			}
			if len(c.gateway.Pending(c.config.Sinks)) != 1 {
				t.Fatal("reordering duplicated pending event")
			}
		})
	}
}

func TestAmbiguousDuplicateAttributeKeysAreNotAdmitted(t *testing.T) {
	request := plogotlp.NewExportRequest()
	if err := request.UnmarshalJSON([]byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"ambiguous"},"attributes":[{"key":"service.instance.id","value":{"stringValue":"source-a"}},{"key":"clicksec.team_id","value":{"stringValue":"caller-one"}},{"key":"clicksec.team_id","value":{"stringValue":"caller-two"}}]}]}]}]}`)); err != nil {
		t.Fatal(err)
	}
	c := equivalenceConnector(t)
	if err := c.ConsumeLogs(context.Background(), request.Logs()); err == nil {
		t.Fatal("ambiguous repeated tenant metadata was admitted")
	}
	if len(c.gateway.Pending(c.config.Sinks)) != 0 {
		t.Fatal("ambiguous input acquired a durable sequence")
	}
}

func TestReorderedRetryMatchesPriorUnnormalizedDurablePayloadAfterRestart(t *testing.T) {
	c := equivalenceConnector(t)
	logs := sharedIdentityInput()
	resource := logs.ResourceLogs().At(0)
	scope := resource.ScopeLogs().At(0)
	record := scope.LogRecords().At(0)
	record.Attributes().PutStr("z", "last")
	record.Attributes().PutStr("a", "first")
	identity, err := canonicalLogEventID(c.config.TeamID, c.config.PipelineID, resource, scope, record)
	if err != nil {
		t.Fatal(err)
	}
	record.Attributes().PutStr("clicksec.event_id", identity)
	record.Attributes().PutStr("clicksec.event_id_version", eventIDVersion)
	record.Attributes().PutStr("clicksec.team_id", c.config.TeamID)
	raw, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	// Seed exactly the insertion-ordered payload that earlier binaries persisted.
	accepted, err := c.gateway.AcceptDurable(context.Background(), Event{EventID: identity, RawOTLP: raw})
	if err != nil {
		t.Fatal(err)
	}
	c.gateway, err = NewGateway(c.gateway.store, c.gateway.state.Owner, NoHooks(), GatewayLimits{RequiredSinks: []string{"primary"}, MaxPendingEvents: defaultMaxPendingEvents, MaxPendingBytes: defaultMaxPendingBytes})
	if err != nil {
		t.Fatal(err)
	}
	logs.MarkReadOnly()
	if err := c.ConsumeLogs(context.Background(), logs); err != nil {
		t.Fatalf("prior durable payload rejected an equivalent retry: %v", err)
	}
	pending := c.gateway.Pending(c.config.Sinks)
	if len(pending) != 1 || pending[0].Sequence != accepted.Sequence || !bytes.Equal(pending[0].RawOTLP, raw) {
		t.Fatal("retry duplicated, resequenced or rewrote the prior raw anchor")
	}
}

func TestRawNormalizationPreservesRealCollisionRefusal(t *testing.T) {
	cases := map[string]func(plog.Logs, bool){
		"severity-text": func(logs plog.Logs, changed bool) {
			value := "info"
			if changed {
				value = "warn"
			}
			identityRecord(logs).SetSeverityText(value)
		},
		"schema-url": func(logs plog.Logs, changed bool) {
			value := "schema-a"
			if changed {
				value = "schema-b"
			}
			logs.ResourceLogs().At(0).SetSchemaUrl(value)
		},
		"integer-vs-double": func(logs plog.Logs, changed bool) {
			if changed {
				identityRecord(logs).Body().SetDouble(1)
			} else {
				identityRecord(logs).Body().SetInt(1)
			}
		},
		"scope-array-order": func(logs plog.Logs, changed bool) {
			values := []int64{1, 2}
			if changed {
				values = []int64{2, 1}
			}
			items := logs.ResourceLogs().At(0).ScopeLogs().At(0).Scope().Attributes().PutEmptySlice("order")
			for _, value := range values {
				items.AppendEmpty().SetInt(value)
			}
		},
	}
	for name, change := range cases {
		t.Run(name, func(t *testing.T) {
			c := equivalenceConnector(t)
			first, second := sharedIdentityInput(), sharedIdentityInput()
			change(first, false)
			change(second, true)
			if err := c.ConsumeLogs(context.Background(), first); err != nil {
				t.Fatal(err)
			}
			before := c.gateway.Pending(c.config.Sinks)
			err := c.ConsumeLogs(context.Background(), second)
			if err == nil || !strings.Contains(err.Error(), "identity collision") {
				t.Fatalf("different raw content did not fail closed: %v", err)
			}
			after := c.gateway.Pending(c.config.Sinks)
			if len(after) != 1 || !bytes.Equal(before[0].RawOTLP, after[0].RawOTLP) {
				t.Fatal("collision changed the durable anchor")
			}
		})
	}
}

func TestRawComparisonRefusesUnrecognizedWireContent(t *testing.T) {
	c := equivalenceConnector(t)
	if err := c.ConsumeLogs(context.Background(), sharedIdentityInput()); err != nil {
		t.Fatal(err)
	}
	prior := c.gateway.Pending(c.config.Sinks)[0]
	// A valid but unknown protobuf field must not disappear during comparison.
	changed := append(append([]byte(nil), prior.RawOTLP...), 0xa0, 0x06, 0x01)
	if _, err := c.gateway.AcceptDurable(context.Background(), Event{EventID: prior.EventID, RawOTLP: changed}); err == nil {
		t.Fatal("comparison silently discarded unrecognized wire content")
	}
	if !bytes.Equal(c.gateway.Pending(c.config.Sinks)[0].RawOTLP, prior.RawOTLP) {
		t.Fatal("unrecognized content changed the retained raw anchor")
	}
}
