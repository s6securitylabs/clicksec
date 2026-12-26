package clickseclifecycle

import "context"

type Epoch string

const (
	EpochOld  Epoch = "old"
	EpochHeld Epoch = "held"
	EpochNew  Epoch = "new"
)

type Owner struct {
	TeamID      string `json:"teamId"`
	PipelineID  string `json:"pipelineId"`
	GatewayID   string `json:"gatewayId"`
	Incarnation string `json:"incarnation"`
}

type Event struct {
	Sinks    []string
	Sequence uint64
	EventID  string
	RawOTLP  []byte
}

type GatewayLimits struct {
	RequiredSinks    []string
	MaxPendingEvents int
	MaxPendingBytes  int
}

type SwitchCommand struct {
	CommandID     string
	OperationID   string
	FenceEpoch    uint64
	PriorRevision uint64
}

type SwitchReceipt struct {
	CommandID       string
	OperationID     string
	Owner           Owner
	FenceEpoch      uint64
	PriorRevision   uint64
	LastOldSequence uint64
	IdentityHash    string
	DurableAt       string
}

type storedEvent struct {
	Sinks    []string `json:"sinks"`
	Sequence uint64
	EventID  string
	RawOTLP  []byte `json:"-"`
	Epoch    Epoch
	Terminal map[string]bool
	Failures map[string]deliveryFailure `json:"failures,omitempty"`
}

type deliveryFailure struct {
	Reason                         string
	Attempts                       uint32
	FirstFailedUnixNano            int64
	LastFailedUnixNano             int64
	RetryAfterUnixNano             int64
	RedriveCommandID               string `json:"redriveCommandId,omitempty"`
	RedriveAtUnixNano              int64  `json:"redriveAtUnixNano,omitempty"`
	RedriveAttempts                uint32 `json:"redriveAttempts,omitempty"`
	RedriveActorUserID             string `json:"redriveActorUserId,omitempty"`
	RedriveReason                  string `json:"redriveReason,omitempty"`
	RedrivePriorRetryAfterUnixNano int64  `json:"redrivePriorRetryAfterUnixNano,omitempty"`
}

type RedriveCommand struct {
	CommandID        string
	Owner            Owner
	Sequence         uint64
	EventID          string
	Sink             string
	ExpectedAttempts uint32
	ActorUserID      string
	Reason           string
}

type RedriveReceipt struct {
	RedriveCommand
	PriorRetryAfterUnixNano int64
	DurableAtUnixNano       int64
}

type EventFailureCursor struct {
	Sequence uint64
	Sink     string
}

type EventFailure struct {
	Sequence               uint64
	EventID                string
	Sink                   string
	Reason                 string
	Attempts               uint32
	FirstFailedUnixNano    int64
	LastFailedUnixNano     int64
	RetryAfterUnixNano     int64
	LastRedriveCommandID   string
	LastRedriveAtUnixNano  int64
	LastRedriveActorUserID string
}

type deliveryAnchor struct {
	Through   uint64
	Sinks     []string
	DurableAt string
}

type gatewayState struct {
	Version          uint8
	Owner            Owner
	Mode             Epoch
	NextSequence     uint64
	Events           []storedEvent
	OldEventIDs      []string
	Receipts         map[string]SwitchReceipt
	DeliveryReceipts map[uint64]deliveryAnchor
	RedriveReceipts  map[string]RedriveReceipt `json:"redriveReceipts,omitempty"`
}

type Store interface {
	Load(context.Context) (gatewayState, bool, error)
	Commit(context.Context, gatewayState) error
}

type Hook string

const (
	BeforeSwitch                 Hook = "before_switch"
	DuringSwitchAfterOldClosed   Hook = "during_switch_after_old_closed"
	AfterDurableReceiptBeforeAck Hook = "after_durable_receipt_before_ack"
)

type Hooks interface{ Reach(Hook) }

type noHooks struct{}

func (noHooks) Reach(Hook) {}
func NoHooks() Hooks       { return noHooks{} }
