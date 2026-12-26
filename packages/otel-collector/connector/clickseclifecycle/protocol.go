package clickseclifecycle

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/open-telemetry/opamp-go/protobufs"
	"google.golang.org/protobuf/encoding/protowire"
)

const (
	lifecycleCapability   = "io.clicksec.lifecycle.v1"
	switchInstructionType = "switch-instruction"
	switchReceiptType     = "switch-receipt"
	deliveryReceiptType   = "delivery-receipt"
)

var (
	objectIDPattern = regexp.MustCompile(`^[a-f0-9]{24}$`)
	digestPattern   = regexp.MustCompile(`^[a-f0-9]{64}$`)
	ownerPattern    = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)
)

type lifecycleInstruction struct {
	CommandID     string
	TeamID        string
	PipelineID    string
	OperationID   string
	GatewayID     string
	Incarnation   string
	FenceEpoch    uint64
	PriorRevision uint64
}

type lifecycleReceipt struct {
	Version         uint64
	CommandID       string
	TeamID          string
	PipelineID      string
	OperationID     string
	GatewayID       string
	Incarnation     string
	FenceEpoch      uint64
	PriorRevision   uint64
	LastOldSequence uint64
	IdentityHash    string
	DurableAt       string
}

type lifecycleDeliveryReceipt struct {
	Version                 uint64
	CommandID               string
	TeamID                  string
	PipelineID              string
	OperationID             string
	GatewayID               string
	Incarnation             string
	Revision                uint64
	TerminalThroughSequence uint64
	Sinks                   []string
	DurableAt               string
}

func appendString(data []byte, number protowire.Number, value string) []byte {
	data = protowire.AppendTag(data, number, protowire.BytesType)
	return protowire.AppendString(data, value)
}

func appendUint(data []byte, number protowire.Number, value uint64) []byte {
	data = protowire.AppendTag(data, number, protowire.VarintType)
	return protowire.AppendVarint(data, value)
}

func validateInstruction(value lifecycleInstruction) error {
	if !digestPattern.MatchString(value.CommandID) ||
		!objectIDPattern.MatchString(value.TeamID) ||
		!objectIDPattern.MatchString(value.PipelineID) ||
		!objectIDPattern.MatchString(value.OperationID) ||
		!ownerPattern.MatchString(value.GatewayID) ||
		!ownerPattern.MatchString(value.Incarnation) ||
		value.FenceEpoch == 0 || value.PriorRevision == 0 {
		return errors.New("invalid lifecycle instruction")
	}
	return nil
}

func encodeLifecycleInstruction(value lifecycleInstruction) ([]byte, error) {
	if err := validateInstruction(value); err != nil {
		return nil, err
	}
	data := appendString(nil, 1, value.CommandID)
	data = appendString(data, 2, value.TeamID)
	data = appendString(data, 3, value.PipelineID)
	data = appendString(data, 4, value.OperationID)
	data = appendString(data, 5, value.GatewayID)
	data = appendString(data, 6, value.Incarnation)
	data = appendUint(data, 7, value.FenceEpoch)
	return appendUint(data, 8, value.PriorRevision), nil
}

func consumeLifecycleFields(data []byte, strings map[protowire.Number]*string, numbers map[protowire.Number]*uint64) error {
	seen := map[protowire.Number]bool{}
	for len(data) > 0 {
		number, wireType, length := protowire.ConsumeTag(data)
		if length < 0 || seen[number] {
			return errors.New("invalid or duplicate lifecycle field")
		}
		seen[number] = true
		data = data[length:]
		if target, ok := strings[number]; ok {
			if wireType != protowire.BytesType {
				return errors.New("invalid lifecycle string field")
			}
			value, consumed := protowire.ConsumeString(data)
			if consumed < 0 {
				return errors.New("invalid lifecycle string value")
			}
			*target = value
			data = data[consumed:]
			continue
		}
		if target, ok := numbers[number]; ok {
			if wireType != protowire.VarintType {
				return errors.New("invalid lifecycle number field")
			}
			value, consumed := protowire.ConsumeVarint(data)
			if consumed < 0 {
				return errors.New("invalid lifecycle number value")
			}
			*target = value
			data = data[consumed:]
			continue
		}
		return fmt.Errorf("unknown lifecycle field %d", number)
	}
	return nil
}

func decodeLifecycleInstruction(data []byte) (lifecycleInstruction, error) {
	var value lifecycleInstruction
	err := consumeLifecycleFields(data, map[protowire.Number]*string{
		1: &value.CommandID, 2: &value.TeamID, 3: &value.PipelineID, 4: &value.OperationID,
		5: &value.GatewayID, 6: &value.Incarnation,
	}, map[protowire.Number]*uint64{7: &value.FenceEpoch, 8: &value.PriorRevision})
	if err != nil {
		return value, err
	}
	return value, validateInstruction(value)
}

func encodeLifecycleReceipt(value lifecycleReceipt) ([]byte, error) {
	if value.Version != 1 || value.DurableAt == "" || !digestPattern.MatchString(value.IdentityHash) {
		return nil, errors.New("invalid lifecycle receipt")
	}
	if _, err := time.Parse(time.RFC3339Nano, value.DurableAt); err != nil {
		return nil, errors.New("invalid lifecycle receipt time")
	}
	if err := validateInstruction(lifecycleInstruction{
		CommandID: value.CommandID, TeamID: value.TeamID, PipelineID: value.PipelineID,
		OperationID: value.OperationID, GatewayID: value.GatewayID, Incarnation: value.Incarnation,
		FenceEpoch: value.FenceEpoch, PriorRevision: value.PriorRevision,
	}); err != nil {
		return nil, err
	}
	data := appendUint(nil, 1, value.Version)
	data = appendString(data, 2, value.CommandID)
	data = appendString(data, 3, value.TeamID)
	data = appendString(data, 4, value.PipelineID)
	data = appendString(data, 5, value.OperationID)
	data = appendString(data, 6, value.GatewayID)
	data = appendString(data, 7, value.Incarnation)
	data = appendUint(data, 8, value.FenceEpoch)
	data = appendUint(data, 9, value.PriorRevision)
	data = appendUint(data, 10, value.LastOldSequence)
	data = appendString(data, 11, value.DurableAt)
	return appendString(data, 12, value.IdentityHash), nil
}

func encodeDeliveryReceipt(value lifecycleDeliveryReceipt) ([]byte, error) {
	if value.Version != 1 || !digestPattern.MatchString(value.CommandID) ||
		!objectIDPattern.MatchString(value.TeamID) || !objectIDPattern.MatchString(value.PipelineID) ||
		!objectIDPattern.MatchString(value.OperationID) || !ownerPattern.MatchString(value.GatewayID) ||
		!ownerPattern.MatchString(value.Incarnation) || value.Revision == 0 || len(value.Sinks) == 0 {
		return nil, errors.New("invalid delivery receipt")
	}
	if _, err := time.Parse(time.RFC3339Nano, value.DurableAt); err != nil {
		return nil, errors.New("invalid delivery receipt time")
	}
	seen := map[string]bool{}
	data := appendUint(nil, 1, value.Version)
	data = appendString(data, 2, value.CommandID)
	data = appendString(data, 3, value.TeamID)
	data = appendString(data, 4, value.PipelineID)
	data = appendString(data, 5, value.OperationID)
	data = appendString(data, 6, value.GatewayID)
	data = appendString(data, 7, value.Incarnation)
	data = appendUint(data, 8, value.Revision)
	data = appendUint(data, 9, value.TerminalThroughSequence)
	for _, sink := range value.Sinks {
		if !ownerPattern.MatchString(sink) || seen[sink] {
			return nil, errors.New("invalid delivery receipt sinks")
		}
		seen[sink] = true
		data = appendString(data, 10, sink)
	}
	return appendString(data, 11, value.DurableAt), nil
}

func decodeLifecycleReceipt(data []byte) (lifecycleReceipt, error) {
	var value lifecycleReceipt
	err := consumeLifecycleFields(data, map[protowire.Number]*string{
		2: &value.CommandID, 3: &value.TeamID, 4: &value.PipelineID, 5: &value.OperationID,
		6: &value.GatewayID, 7: &value.Incarnation, 11: &value.DurableAt, 12: &value.IdentityHash,
	}, map[protowire.Number]*uint64{
		1: &value.Version, 8: &value.FenceEpoch, 9: &value.PriorRevision, 10: &value.LastOldSequence,
	})
	if err != nil {
		return value, err
	}
	_, err = encodeLifecycleReceipt(value)
	return value, err
}

// processLifecycleMessage performs one atomic switch for an instruction that
// names this exact owner and the revision this gateway is actually running. A
// gateway on any other revision is not a valid member of the frozen prior
// revision and fails closed without a durable receipt.
func processLifecycleMessage(ctx context.Context, gateway *Gateway, owner Owner, runningRevision uint64, message *protobufs.CustomMessage) (*protobufs.CustomMessage, error) {
	if message == nil || message.Capability != lifecycleCapability || message.Type != switchInstructionType {
		return nil, errors.New("unsupported lifecycle custom message")
	}
	instruction, err := decodeLifecycleInstruction(message.Data)
	if err != nil {
		return nil, err
	}
	if instruction.TeamID != owner.TeamID || instruction.PipelineID != owner.PipelineID ||
		instruction.GatewayID != owner.GatewayID || instruction.Incarnation != owner.Incarnation {
		return nil, errors.New("lifecycle instruction owner mismatch")
	}
	if instruction.PriorRevision != runningRevision {
		return nil, errors.New("lifecycle instruction prior revision is not running")
	}
	receipt, err := gateway.Switch(ctx, SwitchCommand{
		CommandID: instruction.CommandID, OperationID: instruction.OperationID, FenceEpoch: instruction.FenceEpoch, PriorRevision: instruction.PriorRevision,
	})
	if err != nil {
		return nil, err
	}
	data, err := encodeLifecycleReceipt(lifecycleReceipt{
		Version: 1, CommandID: receipt.CommandID, TeamID: receipt.Owner.TeamID,
		PipelineID: receipt.Owner.PipelineID, OperationID: instruction.OperationID,
		GatewayID: receipt.Owner.GatewayID, Incarnation: receipt.Owner.Incarnation,
		FenceEpoch: receipt.FenceEpoch, PriorRevision: receipt.PriorRevision,
		LastOldSequence: receipt.LastOldSequence, IdentityHash: receipt.IdentityHash, DurableAt: receipt.DurableAt,
	})
	if err != nil {
		return nil, err
	}
	return &protobufs.CustomMessage{Capability: lifecycleCapability, Type: switchReceiptType, Data: data}, nil
}
