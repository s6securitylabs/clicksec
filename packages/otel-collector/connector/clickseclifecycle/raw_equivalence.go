package clickseclifecycle

import (
	"bytes"
	"errors"
	"sort"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
)

// Earlier binaries persisted insertion-ordered maps. Compare private decoded
// copies on a byte mismatch, without rewriting their durable sequence or payload.
func equivalentRawLogs(left, right []byte) bool {
	if bytes.Equal(left, right) {
		return true
	}
	normalized := make([][]byte, 0, 2)
	for _, raw := range [][]byte{left, right} {
		request := plogotlp.NewExportRequest()
		if err := request.UnmarshalProto(raw); err != nil {
			return false
		}
		// Stored anchors were marshaled by this pinned pdata contract. Refuse
		// unknown or noncanonical wire fields that decoding would discard.
		roundTrip, err := request.MarshalProto()
		if err != nil || !bytes.Equal(raw, roundTrip) {
			return false
		}
		for i := 0; i < request.Logs().ResourceLogs().Len(); i++ {
			resource := request.Logs().ResourceLogs().At(i)
			resource.Resource().Attributes().Remove("clicksec.pipeline_id")
			for j := 0; j < resource.ScopeLogs().Len(); j++ {
				scope := resource.ScopeLogs().At(j)
				scope.Scope().Attributes().Remove("clicksec.pipeline_id")
				for k := 0; k < scope.LogRecords().Len(); k++ {
					scope.LogRecords().At(k).Attributes().Remove("clicksec.pipeline_id")
				}
			}
		}
		if err := normalizeLogMaps(request.Logs()); err != nil {
			return false
		}
		encoded, err := request.MarshalProto()
		if err != nil {
			return false
		}
		normalized = append(normalized, encoded)
	}
	return bytes.Equal(normalized[0], normalized[1])
}

// normalizeLogMaps changes only a private one-record copy. OTLP maps have no
// semantic ordering, but their protobuf representation preserves insertion order.
// Keep value types, array order and every non-map field intact for collision checks.
func normalizeLogMaps(logs plog.Logs) error {
	if logs.ResourceLogs().Len() != 1 || logs.ResourceLogs().At(0).ScopeLogs().Len() != 1 || logs.ResourceLogs().At(0).ScopeLogs().At(0).LogRecords().Len() != 1 {
		return errors.New("durable lifecycle payload must contain one log record")
	}
	resource := logs.ResourceLogs().At(0)
	scope := resource.ScopeLogs().At(0)
	record := scope.LogRecords().At(0)
	for _, attributes := range []pcommon.Map{resource.Resource().Attributes(), scope.Scope().Attributes(), record.Attributes()} {
		if err := normalizeOTLPMap(attributes); err != nil {
			return err
		}
	}
	return normalizeOTLPValue(record.Body())
}

func normalizeOTLPValue(value pcommon.Value) error {
	switch value.Type() {
	case pcommon.ValueTypeMap:
		return normalizeOTLPMap(value.Map())
	case pcommon.ValueTypeSlice:
		items := value.Slice()
		for index := 0; index < items.Len(); index++ {
			if err := normalizeOTLPValue(items.At(index)); err != nil {
				return err
			}
		}
	}
	return nil
}

func normalizeOTLPMap(attributes pcommon.Map) error {
	keys := make([]string, 0, attributes.Len())
	seen := make(map[string]bool, attributes.Len())
	var invalid error
	attributes.Range(func(key string, value pcommon.Value) bool {
		if seen[key] {
			invalid = errors.New("ambiguous duplicate OTLP attribute key")
			return false
		}
		seen[key] = true
		keys = append(keys, key)
		invalid = normalizeOTLPValue(value)
		return invalid == nil
	})
	if invalid != nil {
		return invalid
	}
	if len(keys) < 2 {
		return nil
	}
	sort.Strings(keys)
	normalized := pcommon.NewMap()
	for _, key := range keys {
		value, _ := attributes.Get(key)
		value.CopyTo(normalized.PutEmpty(key))
	}
	normalized.MoveTo(attributes)
	return nil
}
