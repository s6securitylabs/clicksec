package clickseclifecycle

import (
	"errors"
	"math"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"google.golang.org/protobuf/encoding/protowire"
)

const (
	failureInventoryRequestType  = "failure-inventory-request"
	failureInventoryResponseType = "failure-inventory-response"
	maxFailureInventoryPage      = 25
)

type FailureInventoryRequest struct {
	RequestID string
	Owner     Owner
	After     EventFailureCursor
	Limit     uint32
}

type FailureInventoryResponse struct {
	RequestID          string
	Owner              Owner
	ThroughSequence    uint64
	CapturedAtUnixNano int64
	Entries            []EventFailure
}

func validFailureInventoryRequest(value FailureInventoryRequest) bool {
	return digestPattern.MatchString(value.RequestID) &&
		objectIDPattern.MatchString(value.Owner.TeamID) && objectIDPattern.MatchString(value.Owner.PipelineID) &&
		ownerPattern.MatchString(value.Owner.GatewayID) && ownerPattern.MatchString(value.Owner.Incarnation) &&
		(value.After.Sink == "" || (value.After.Sequence > 0 && ownerPattern.MatchString(value.After.Sink))) &&
		value.Limit > 0 && value.Limit <= maxFailureInventoryPage
}

func encodeFailureInventoryRequest(value FailureInventoryRequest) ([]byte, error) {
	if !validFailureInventoryRequest(value) {
		return nil, errors.New("invalid failure inventory request")
	}
	data := appendString(nil, 1, value.RequestID)
	data = appendString(data, 2, value.Owner.TeamID)
	data = appendString(data, 3, value.Owner.PipelineID)
	data = appendString(data, 4, value.Owner.GatewayID)
	data = appendString(data, 5, value.Owner.Incarnation)
	data = appendUint(data, 6, value.After.Sequence)
	data = appendString(data, 7, value.After.Sink)
	return appendUint(data, 8, uint64(value.Limit)), nil
}

func decodeFailureInventoryRequest(data []byte) (FailureInventoryRequest, error) {
	var value FailureInventoryRequest
	var limit uint64
	err := consumeLifecycleFields(data, map[protowire.Number]*string{
		1: &value.RequestID, 2: &value.Owner.TeamID, 3: &value.Owner.PipelineID,
		4: &value.Owner.GatewayID, 5: &value.Owner.Incarnation, 7: &value.After.Sink,
	}, map[protowire.Number]*uint64{6: &value.After.Sequence, 8: &limit})
	if err != nil || limit > math.MaxUint32 {
		return FailureInventoryRequest{}, errors.New("invalid failure inventory fields")
	}
	value.Limit = uint32(limit)
	if !validFailureInventoryRequest(value) {
		return FailureInventoryRequest{}, errors.New("invalid failure inventory request")
	}
	return value, nil
}

func encodeFailureEntry(value EventFailure) ([]byte, error) {
	if value.Sequence == 0 || !digestPattern.MatchString(value.EventID) ||
		!ownerPattern.MatchString(value.Sink) || value.Reason == "" || len(value.Reason) > 128 ||
		value.Attempts == 0 || value.FirstFailedUnixNano <= 0 || value.LastFailedUnixNano <= 0 ||
		(value.RetryAfterUnixNano != 0 && value.RetryAfterUnixNano < value.LastFailedUnixNano) ||
		(value.LastRedriveCommandID != "" && !digestPattern.MatchString(value.LastRedriveCommandID)) ||
		(value.LastRedriveCommandID != "" && (value.LastRedriveAtUnixNano <= 0 || !objectIDPattern.MatchString(value.LastRedriveActorUserID))) ||
		(value.LastRedriveCommandID == "" && (value.LastRedriveAtUnixNano != 0 || value.LastRedriveActorUserID != "")) {
		return nil, errors.New("invalid failure inventory entry")
	}
	data := appendUint(nil, 1, value.Sequence)
	data = appendString(data, 2, value.EventID)
	data = appendString(data, 3, value.Sink)
	data = appendString(data, 4, value.Reason)
	data = appendUint(data, 5, uint64(value.Attempts))
	data = appendUint(data, 6, uint64(value.FirstFailedUnixNano))
	data = appendUint(data, 7, uint64(value.LastFailedUnixNano))
	data = appendUint(data, 8, uint64(value.RetryAfterUnixNano))
	if value.LastRedriveCommandID != "" {
		data = appendString(data, 9, value.LastRedriveCommandID)
		data = appendUint(data, 10, uint64(value.LastRedriveAtUnixNano))
		data = appendString(data, 11, value.LastRedriveActorUserID)
	}
	return data, nil
}

func decodeFailureEntry(data []byte) (EventFailure, error) {
	var value EventFailure
	var attempts, first, last, retry, redriveAt uint64
	err := consumeLifecycleFields(data, map[protowire.Number]*string{
		2: &value.EventID, 3: &value.Sink, 4: &value.Reason,
		9: &value.LastRedriveCommandID, 11: &value.LastRedriveActorUserID,
	}, map[protowire.Number]*uint64{
		1: &value.Sequence, 5: &attempts, 6: &first, 7: &last, 8: &retry, 10: &redriveAt,
	})
	if err != nil || attempts > math.MaxUint32 || first > math.MaxInt64 || last > math.MaxInt64 || retry > math.MaxInt64 || redriveAt > math.MaxInt64 {
		return EventFailure{}, errors.New("invalid failure inventory entry")
	}
	value.Attempts, value.FirstFailedUnixNano, value.LastFailedUnixNano = uint32(attempts), int64(first), int64(last)
	value.RetryAfterUnixNano, value.LastRedriveAtUnixNano = int64(retry), int64(redriveAt)
	if _, err := encodeFailureEntry(value); err != nil {
		return EventFailure{}, err
	}
	return value, nil
}

func encodeFailureInventoryResponse(value FailureInventoryResponse) ([]byte, error) {
	if !validFailureInventoryRequest(FailureInventoryRequest{RequestID: value.RequestID, Owner: value.Owner, Limit: 1}) ||
		value.CapturedAtUnixNano <= 0 || len(value.Entries) > maxFailureInventoryPage {
		return nil, errors.New("invalid failure inventory response")
	}
	data := appendString(nil, 1, value.RequestID)
	data = appendString(data, 2, value.Owner.TeamID)
	data = appendString(data, 3, value.Owner.PipelineID)
	data = appendString(data, 4, value.Owner.GatewayID)
	data = appendString(data, 5, value.Owner.Incarnation)
	data = appendUint(data, 6, value.ThroughSequence)
	data = appendUint(data, 7, uint64(value.CapturedAtUnixNano))
	for _, entry := range value.Entries {
		if entry.Sequence > value.ThroughSequence {
			return nil, errors.New("failure inventory entry exceeds boundary")
		}
		encoded, err := encodeFailureEntry(entry)
		if err != nil {
			return nil, err
		}
		data = protowire.AppendTag(data, 8, protowire.BytesType)
		data = protowire.AppendBytes(data, encoded)
	}
	return data, nil
}

func decodeFailureInventoryResponse(data []byte) (FailureInventoryResponse, error) {
	var value FailureInventoryResponse
	var captured uint64
	seen := map[protowire.Number]bool{}
	strings := map[protowire.Number]*string{
		1: &value.RequestID, 2: &value.Owner.TeamID, 3: &value.Owner.PipelineID,
		4: &value.Owner.GatewayID, 5: &value.Owner.Incarnation,
	}
	numbers := map[protowire.Number]*uint64{6: &value.ThroughSequence, 7: &captured}
	for len(data) > 0 {
		number, wireType, size := protowire.ConsumeTag(data)
		if size < 0 || (seen[number] && number != 8) {
			return FailureInventoryResponse{}, errors.New("invalid failure inventory field")
		}
		seen[number] = true
		data = data[size:]
		if target, ok := strings[number]; ok && wireType == protowire.BytesType {
			item, consumed := protowire.ConsumeString(data)
			if consumed < 0 {
				return FailureInventoryResponse{}, errors.New("invalid failure inventory string")
			}
			*target, data = item, data[consumed:]
		} else if target, ok := numbers[number]; ok && wireType == protowire.VarintType {
			item, consumed := protowire.ConsumeVarint(data)
			if consumed < 0 {
				return FailureInventoryResponse{}, errors.New("invalid failure inventory number")
			}
			*target, data = item, data[consumed:]
		} else if number == 8 && wireType == protowire.BytesType && len(value.Entries) < maxFailureInventoryPage {
			item, consumed := protowire.ConsumeBytes(data)
			if consumed < 0 {
				return FailureInventoryResponse{}, errors.New("invalid failure inventory list")
			}
			entry, err := decodeFailureEntry(item)
			if err != nil {
				return FailureInventoryResponse{}, err
			}
			value.Entries = append(value.Entries, entry)
			data = data[consumed:]
		} else {
			return FailureInventoryResponse{}, errors.New("unknown failure inventory field")
		}
	}
	if captured > math.MaxInt64 {
		return FailureInventoryResponse{}, errors.New("invalid failure inventory time")
	}
	value.CapturedAtUnixNano = int64(captured)
	if _, err := encodeFailureInventoryResponse(value); err != nil {
		return FailureInventoryResponse{}, err
	}
	return value, nil
}

func processFailureInventoryMessage(gateway *Gateway, owner Owner, sinks []string, message *protobufs.CustomMessage, at time.Time) (*protobufs.CustomMessage, error) {
	if message == nil || message.Capability != lifecycleCapability || message.Type != failureInventoryRequestType || at.IsZero() {
		return nil, errors.New("unsupported failure inventory request")
	}
	request, err := decodeFailureInventoryRequest(message.Data)
	if err != nil {
		return nil, err
	}
	if request.Owner != owner {
		return nil, errors.New("failure inventory transport owner mismatch")
	}
	entries := gateway.PendingFailures(sinks, request.After, int(request.Limit))
	response := FailureInventoryResponse{RequestID: request.RequestID, Owner: owner, Entries: entries, ThroughSequence: gateway.PendingBoundary(), CapturedAtUnixNano: at.UnixNano()}
	data, err := encodeFailureInventoryResponse(response)
	if err != nil {
		return nil, err
	}
	return &protobufs.CustomMessage{Capability: lifecycleCapability, Type: failureInventoryResponseType, Data: data}, nil
}
