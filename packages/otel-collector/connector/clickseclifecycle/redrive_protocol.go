package clickseclifecycle

import (
	"context"
	"errors"
	"math"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"google.golang.org/protobuf/encoding/protowire"
)

const (
	redriveInstructionType = "redrive-instruction"
	redriveReceiptType     = "redrive-receipt"
)

func encodeRedriveInstruction(command RedriveCommand) ([]byte, error) {
	if !validRedriveCommand(command) || !objectIDPattern.MatchString(command.Owner.TeamID) ||
		!objectIDPattern.MatchString(command.Owner.PipelineID) ||
		!ownerPattern.MatchString(command.Owner.GatewayID) || !ownerPattern.MatchString(command.Owner.Incarnation) {
		return nil, errors.New("invalid redrive instruction")
	}
	data := appendString(nil, 1, command.CommandID)
	data = appendString(data, 2, command.Owner.TeamID)
	data = appendString(data, 3, command.Owner.PipelineID)
	data = appendString(data, 4, command.Owner.GatewayID)
	data = appendString(data, 5, command.Owner.Incarnation)
	data = appendUint(data, 6, command.Sequence)
	data = appendString(data, 7, command.EventID)
	data = appendString(data, 8, command.Sink)
	data = appendUint(data, 9, uint64(command.ExpectedAttempts))
	data = appendString(data, 10, command.ActorUserID)
	return appendString(data, 11, command.Reason), nil
}

func decodeRedriveFields(data []byte, receipt bool) (RedriveReceipt, error) {
	var value RedriveReceipt
	var attempts, previous, durable uint64
	strings := map[protowire.Number]*string{
		1: &value.CommandID, 2: &value.Owner.TeamID, 3: &value.Owner.PipelineID,
		4: &value.Owner.GatewayID, 5: &value.Owner.Incarnation,
		7: &value.EventID, 8: &value.Sink, 10: &value.ActorUserID, 11: &value.Reason,
	}
	numbers := map[protowire.Number]*uint64{6: &value.Sequence, 9: &attempts}
	if receipt {
		numbers[12] = &previous
		numbers[13] = &durable
	}
	if err := consumeLifecycleFields(data, strings, numbers); err != nil {
		return RedriveReceipt{}, err
	}
	if attempts == 0 || attempts > math.MaxUint32 || previous > math.MaxInt64 || durable > math.MaxInt64 {
		return RedriveReceipt{}, errors.New("redrive number out of range")
	}
	value.ExpectedAttempts = uint32(attempts)
	if _, err := encodeRedriveInstruction(value.RedriveCommand); err != nil {
		return RedriveReceipt{}, err
	}
	if receipt {
		if previous == 0 || durable == 0 {
			return RedriveReceipt{}, errors.New("redrive receipt time missing")
		}
		value.PriorRetryAfterUnixNano = int64(previous)
		value.DurableAtUnixNano = int64(durable)
	}
	return value, nil
}

func decodeRedriveInstruction(data []byte) (RedriveCommand, error) {
	value, err := decodeRedriveFields(data, false)
	return value.RedriveCommand, err
}

func encodeRedriveReceipt(value RedriveReceipt) ([]byte, error) {
	data, err := encodeRedriveInstruction(value.RedriveCommand)
	if err != nil {
		return nil, err
	}
	if value.PriorRetryAfterUnixNano <= 0 || value.DurableAtUnixNano <= 0 {
		return nil, errors.New("redrive receipt time missing")
	}
	data = appendUint(data, 12, uint64(value.PriorRetryAfterUnixNano))
	return appendUint(data, 13, uint64(value.DurableAtUnixNano)), nil
}

func decodeRedriveReceipt(data []byte) (RedriveReceipt, error) {
	return decodeRedriveFields(data, true)
}

func processRedriveMessage(ctx context.Context, gateway *Gateway, owner Owner, message *protobufs.CustomMessage, at time.Time) (*protobufs.CustomMessage, error) {
	if message == nil || message.Capability != lifecycleCapability || message.Type != redriveInstructionType {
		return nil, errors.New("unsupported redrive custom message")
	}
	command, err := decodeRedriveInstruction(message.Data)
	if err != nil {
		return nil, err
	}
	if command.Owner != owner {
		return nil, errors.New("redrive transport owner mismatch")
	}
	receipt, err := gateway.RedriveFailure(ctx, command, at)
	if err != nil {
		var refusal *redrivePreconditionError
		if errors.As(err, &refusal) {
			data, encodeErr := encodeRedriveRefusal(RedriveRefusal{RedriveCommand: command, Code: refusal.code, ObservedAtUnixNano: at.UnixNano()})
			if encodeErr != nil {
				return nil, encodeErr
			}
			return &protobufs.CustomMessage{Capability: lifecycleCapability, Type: redriveRefusalType, Data: data}, nil
		}
		return nil, err
	}
	data, err := encodeRedriveReceipt(receipt)
	if err != nil {
		return nil, err
	}
	return &protobufs.CustomMessage{Capability: lifecycleCapability, Type: redriveReceiptType, Data: data}, nil
}
