package clickseclifecycle

import (
	"bytes"
	"context"
	"testing"

	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

func TestResourceOnlySourceIdentityPreservesImmutableSDKInput(t *testing.T) {
	logs := sharedIdentityInput()
	resource := logs.ResourceLogs().At(0)
	scope := resource.ScopeLogs().At(0)
	record := scope.LogRecords().At(0)
	record.Attributes().Remove("service.instance.id")
	resource.Resource().Attributes().PutStr("service.instance.id", "sdk-instance")
	resource.Resource().Attributes().PutStr("clicksec.pipeline_id", "forged-pipeline")
	record.Attributes().PutStr("clicksec.replay_command_id", "forged-command")
	wantID, err := canonicalLogEventID("team-a", "pipeline-a", resource, scope, record)
	if err != nil {
		t.Fatal(err)
	}
	before, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil {
		t.Fatal(err)
	}
	logs.MarkReadOnly()
	var delivered plog.Logs
	next, err := consumer.NewLogs(func(_ context.Context, value plog.Logs) error { delivered = value; return nil })
	if err != nil {
		t.Fatal(err)
	}
	connector := identityTestConnector(t, "pipeline-a", next)
	if err := connector.ConsumeLogs(context.Background(), logs); err != nil {
		t.Fatal(err)
	}
	if err := connector.recoverPending(context.Background()); err != nil {
		t.Fatal(err)
	}
	after, err := plogotlp.NewExportRequestFromLogs(logs).MarshalProto()
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("resource fallback mutated shared raw input", err)
	}
	outResource := delivered.ResourceLogs().At(0)
	out := outResource.ScopeLogs().At(0).LogRecords().At(0)
	assertOneAttribute(t, outResource.Resource().Attributes(), "service.instance.id", "sdk-instance")
	assertOneAttribute(t, out.Attributes(), "clicksec.event_id", wantID)
	assertOneAttribute(t, out.Attributes(), "clicksec.event_id_version", eventIDVersion)
	assertOneAttribute(t, out.Attributes(), "clicksec.team_id", "team-a")
	assertOneAttribute(t, out.Attributes(), "clicksec.pipeline_id", "pipeline-a")
	if _, found := out.Attributes().Get("service.instance.id"); found {
		t.Fatal("fallback changed raw source attribute location")
	}
	if _, found := out.Attributes().Get("clicksec.replay_command_id"); found {
		t.Fatal("untrusted replay marker survived")
	}
	if _, found := outResource.Resource().Attributes().Get("clicksec.pipeline_id"); found {
		t.Fatal("untrusted outer pipeline marker survived")
	}
	if out.Body().Str() != "immutable shared input" {
		t.Fatal("raw body changed")
	}
}

func TestResourceFallbackDoesNotReplaceAnInvalidPresentRecordIdentity(t *testing.T) {
	identify := func(change func(plog.LogRecord)) string {
		t.Helper()
		logs := sharedIdentityInput()
		resource := logs.ResourceLogs().At(0)
		scope := resource.ScopeLogs().At(0)
		record := scope.LogRecords().At(0)
		resource.Resource().Attributes().PutStr("service.instance.id", "sdk-instance")
		change(record)
		id, err := canonicalLogEventID("team-a", "pipeline-a", resource, scope, record)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	seen := map[string]string{}
	for name, change := range map[string]func(plog.LogRecord){
		"resource value used": func(r plog.LogRecord) { r.Attributes().Remove("service.instance.id") },
		"number":              func(r plog.LogRecord) { r.Attributes().PutInt("service.instance.id", 123) },
		"another number":      func(r plog.LogRecord) { r.Attributes().PutInt("service.instance.id", 456) },
		"empty text":          func(r plog.LogRecord) { r.Attributes().PutStr("service.instance.id", "") },
	} {
		id := identify(change)
		if other, found := seen[id]; found {
			t.Fatalf("%q and %q share an identity", name, other)
		}
		seen[id] = name
	}
}
