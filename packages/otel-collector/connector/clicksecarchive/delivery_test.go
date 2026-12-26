package clicksecarchive

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/client"
	"go.opentelemetry.io/collector/consumer"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
)

func TestDeliveryReplacesCallerTopicAndKeyAndChecksBoundsBeforeEffects(t *testing.T) {
	observed := 0
	next, _ := consumer.NewLogs(func(ctx context.Context, logs plog.Logs) error {
		observed++
		metadata := client.FromContext(ctx).Metadata
		team, pipeline := ownerTokens(owner)
		if metadata.Get("clicksec-archive-topic")[0] != "clicksec.logs.otlp.v1."+team+"."+pipeline || metadata.Get("clicksec-archive-key")[0] != team+":"+strings.Repeat("a", 64) {
			t.Fatal("caller selected routing metadata")
		}
		if logs.LogRecordCount() != 1 {
			t.Fatal("not one message per record")
		}
		body := logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().At(0).Body()
		if body.Type() != pcommon.ValueTypeBytes {
			t.Fatal("maintained Kafka raw encoding JSON-quotes string bodies; archive requires verbatim JSON bytes")
		}
		var record Envelope
		if err := json.Unmarshal(body.Bytes().AsRaw(), &record); err != nil || record.Contract != contractVersion {
			t.Fatal("raw body is not a native archive JSON object")
		}
		return nil
	})
	c := &archiveConnector{config: owner, next: next}
	data := plog.NewLogs()
	records := data.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords()
	r := records.AppendEmpty()
	stamp(r.Attributes(), "clicksec.event-id.v1")
	r.Body().SetStr("raw")
	ctx := client.NewContext(context.Background(), client.Info{Metadata: client.NewMetadata(map[string][]string{"clicksec-archive-topic": {"foreign"}, "clicksec-archive-key": {"forged"}})})
	if err := c.ConsumeLogs(ctx, data); err != nil {
		t.Fatal(err)
	}
	if observed != 1 {
		t.Fatal("not delivered")
	}
	r.CopyTo(records.AppendEmpty())
	c.config.MaxRecords = 1
	if err := c.ConsumeLogs(ctx, data); err == nil {
		t.Fatal("bound not enforced")
	}
	if observed != 1 {
		t.Fatal("partial admission before validation")
	}
}
