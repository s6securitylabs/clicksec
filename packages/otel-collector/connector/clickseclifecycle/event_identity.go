package clickseclifecycle

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

const eventIDVersion = "clicksec.event-id.v1"

// The connector's own settings are incomplete. This is never the sender's
// fault, so it must stay separate from a record that cannot be identified.
var errIdentityDomain = errors.New("event identity domain is incomplete")

func writeFrame(out *bytes.Buffer, kind byte, value []byte) error {
	if uint64(len(value)) > uint64(^uint32(0)) {
		return errors.New("identity field is too large")
	}
	out.WriteByte(kind)
	var length [4]byte
	binary.BigEndian.PutUint32(length[:], uint32(len(value)))
	out.Write(length[:])
	out.Write(value)
	return nil
}

func writeJSONFrame(out *bytes.Buffer, value any) error {
	encoded, err := json.Marshal(value)
	if err != nil {
		return fmt.Errorf("marshal identity field: %w", err)
	}
	return writeFrame(out, 6, encoded)
}

func writeLogValueFrame(out *bytes.Buffer, value any) error {
	switch typed := value.(type) {
	case nil:
		return writeFrame(out, 7, nil)
	case string:
		return writeFrame(out, 1, []byte(typed))
	case []byte:
		return writeFrame(out, 2, typed)
	case bool:
		if typed {
			return writeFrame(out, 5, []byte("1"))
		}
		return writeFrame(out, 5, []byte("0"))
	case int64, float64:
		encoded, err := json.Marshal(typed)
		if err != nil {
			return err
		}
		return writeFrame(out, 3, encoded)
	default:
		return writeJSONFrame(out, typed)
	}
}

func reservedRecordAttribute(key string) bool {
	switch key {
	case "clicksec.event_id", "clicksec.event_id_version", "clicksec.team_id", "clicksec.pipeline_id", "clicksec.replay_command_id":
		return true
	default:
		return false
	}
}

// wholeRecordEventID identifies a log whose sender gave no usable
// service.instance.id. Nothing names the sender, so the identity covers every
// field we keep: two logs share it only when they are the same in every way.
// The empty frame of kind 0 stands where the sender's name normally goes. A
// named sender always has a frame of kind 1 there, so the two forms cannot
// produce the same input.
func wholeRecordEventID(teamID, pipelineID string, resource plog.ResourceLogs, scope plog.ScopeLogs, record plog.LogRecord) (string, error) {
	single := oneLog(resource, scope, record)
	resourceCopy := single.ResourceLogs().At(0)
	scopeCopy := resourceCopy.ScopeLogs().At(0)
	resourceCopy.Resource().Attributes().Remove("clicksec.pipeline_id")
	scopeCopy.Scope().Attributes().Remove("clicksec.pipeline_id")
	scopeCopy.LogRecords().At(0).Attributes().RemoveIf(func(key string, _ pcommon.Value) bool {
		return reservedRecordAttribute(key)
	})
	if err := normalizeLogMaps(single); err != nil {
		return "", err
	}
	raw, err := plogotlp.NewExportRequestFromLogs(single).MarshalProto()
	if err != nil {
		return "", err
	}
	out := bytes.NewBufferString(eventIDVersion + "\x00")
	for _, value := range []string{teamID, pipelineID, "logs", "otlp"} {
		if err := writeFrame(out, 1, []byte(value)); err != nil {
			return "", err
		}
	}
	if err := writeFrame(out, 0, nil); err != nil {
		return "", err
	}
	if err := writeFrame(out, 2, raw); err != nil {
		return "", err
	}
	digest := sha256.Sum256(out.Bytes())
	return hex.EncodeToString(digest[:]), nil
}

func canonicalLogEventID(teamID, pipelineID string, resource plog.ResourceLogs, scope plog.ScopeLogs, record plog.LogRecord) (string, error) {
	sourceIdentity, found := record.Attributes().Get("service.instance.id")
	// SDK resource attributes retain their original location. The immutable
	// canonical input may read the resource only when the record has no key;
	// all previously accepted record-present identities remain byte-identical.
	if !found {
		sourceIdentity, found = resource.Resource().Attributes().Get("service.instance.id")
	}
	if teamID == "" || pipelineID == "" {
		return "", errIdentityDomain
	}
	// A record value that is present but empty or not text is not replaced by
	// the resource's value. It stays in the record and is hashed with it.
	if !found || sourceIdentity.Str() == "" {
		return wholeRecordEventID(teamID, pipelineID, resource, scope, record)
	}
	out := bytes.NewBufferString(eventIDVersion + "\x00")
	for _, value := range []string{teamID, pipelineID, "logs", "otlp", sourceIdentity.Str()} {
		if err := writeFrame(out, 1, []byte(value)); err != nil {
			return "", err
		}
	}
	for _, value := range []string{
		fmt.Sprint(uint64(record.ObservedTimestamp())),
		fmt.Sprint(uint64(record.Timestamp())),
	} {
		if err := writeFrame(out, 4, []byte(value)); err != nil {
			return "", err
		}
	}
	traceID := record.TraceID()
	spanID := record.SpanID()
	for _, value := range []string{
		hex.EncodeToString(traceID[:]),
		hex.EncodeToString(spanID[:]),
	} {
		if err := writeFrame(out, 1, []byte(value)); err != nil {
			return "", err
		}
	}
	severity, err := json.Marshal(int64(record.SeverityNumber()))
	if err != nil {
		return "", err
	}
	if err := writeFrame(out, 3, severity); err != nil {
		return "", err
	}
	if err := writeLogValueFrame(out, record.Body().AsRaw()); err != nil {
		return "", err
	}
	resourceAttributes := resource.Resource().Attributes().AsRaw()
	delete(resourceAttributes, "clicksec.pipeline_id")
	if err := writeJSONFrame(out, resourceAttributes); err != nil {
		return "", err
	}
	scopeValue := map[string]any{"name": scope.Scope().Name()}
	if scope.Scope().Version() != "" {
		scopeValue["version"] = scope.Scope().Version()
	}
	if err := writeJSONFrame(out, scopeValue); err != nil {
		return "", err
	}
	attributes := record.Attributes().AsRaw()
	delete(attributes, "service.instance.id")
	delete(attributes, "clicksec.event_id")
	delete(attributes, "clicksec.event_id_version")
	delete(attributes, "clicksec.team_id")
	delete(attributes, "clicksec.pipeline_id")
	delete(attributes, "clicksec.replay_command_id")
	if err := writeJSONFrame(out, attributes); err != nil {
		return "", err
	}
	digest := sha256.Sum256(out.Bytes())
	return hex.EncodeToString(digest[:]), nil
}
