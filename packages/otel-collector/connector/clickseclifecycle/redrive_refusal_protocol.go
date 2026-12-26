package clickseclifecycle

import (
	"errors"
	"math"

	"google.golang.org/protobuf/encoding/protowire"
)

const redriveRefusalType = "redrive-refusal"

type RedriveRefusal struct {
	RedriveCommand
	Code               string
	ObservedAtUnixNano int64
}

func validRedriveRefusal(value RedriveRefusal) bool {
	switch value.Code {
	case "owner_or_destination", "command_conflict", "receipt_capacity", "event_or_terminal", "no_failure", "failure_changed", "sequence_missing":
		return value.ObservedAtUnixNano > 0
	default:
		return false
	}
}

func encodeRedriveRefusal(value RedriveRefusal) ([]byte, error) {
	data, err := encodeRedriveInstruction(value.RedriveCommand)
	if err != nil || !validRedriveRefusal(value) {
		return nil, errors.New("invalid redrive refusal")
	}
	data = appendString(data, 12, value.Code)
	return appendUint(data, 13, uint64(value.ObservedAtUnixNano)), nil
}

func decodeRedriveRefusal(data []byte) (RedriveRefusal, error) {
	var value RedriveRefusal
	var attempts, observed uint64
	err := consumeLifecycleFields(data, map[protowire.Number]*string{
		1: &value.CommandID, 2: &value.Owner.TeamID, 3: &value.Owner.PipelineID,
		4: &value.Owner.GatewayID, 5: &value.Owner.Incarnation,
		7: &value.EventID, 8: &value.Sink, 10: &value.ActorUserID,
		11: &value.Reason, 12: &value.Code,
	}, map[protowire.Number]*uint64{6: &value.Sequence, 9: &attempts, 13: &observed})
	if err != nil || attempts > math.MaxUint32 || observed > math.MaxInt64 {
		return RedriveRefusal{}, errors.New("invalid redrive refusal")
	}
	value.ExpectedAttempts = uint32(attempts)
	value.ObservedAtUnixNano = int64(observed)
	if _, err := encodeRedriveRefusal(value); err != nil {
		return RedriveRefusal{}, err
	}
	return value, nil
}
