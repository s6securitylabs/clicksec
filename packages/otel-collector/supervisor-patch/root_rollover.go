// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/open-telemetry/opamp-go/protobufs"
	"google.golang.org/protobuf/proto"
)

const clicksecRootHeader = "X-ClickSec-Root-Rollover"
const clicksecRootReceiptAttribute = "clicksec.supervisor.root_rollover.receipt"
const clicksecRootVersionAttribute = "clicksec.supervisor.root_rollover.version"
const clicksecMaxGeneration = uint64(9007199254740991)

var clicksecRootUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
var clicksecRootDigest = regexp.MustCompile(`^[0-9a-f]{64}$`)

func clicksecRejectDuplicateJSON(data []byte) error {
	d := json.NewDecoder(strings.NewReader(string(data)))
	var value func() error
	value = func() error {
		token, err := d.Token()
		if err != nil {
			return err
		}
		switch token {
		case json.Delim('{'):
			keys := map[string]bool{}
			for d.More() {
				token, err := d.Token()
				if err != nil {
					return err
				}
				key, ok := token.(string)
				if !ok || keys[key] {
					return errors.New("ClickSec private JSON contains duplicate keys")
				}
				keys[key] = true
				if err := value(); err != nil {
					return err
				}
			}
			_, err = d.Token()
			return err
		case json.Delim('['):
			for d.More() {
				if err := value(); err != nil {
					return err
				}
			}
			_, err = d.Token()
			return err
		}
		return nil
	}
	if err := value(); err != nil {
		return err
	}
	if _, err := d.Token(); !errors.Is(err, io.EOF) {
		return errors.New("ClickSec private JSON contains trailing values")
	}
	return nil
}

type clicksecRootControl struct {
	Version                   int    `json:"version"`
	OperationID               string `json:"operationId"`
	Stage                     string `json:"stage"`
	StageGeneration           uint64 `json:"stageGeneration"`
	PolicyDigest              string `json:"policyDigest"`
	RequestedIssuerGeneration uint64 `json:"requestedIssuerGeneration"`
	Nonce                     string `json:"nonce"`
}

func (c *clicksecRootControl) validate() error {
	if c == nil || c.Version != 1 || !clicksecRootUUID.MatchString(c.OperationID) ||
		(c.Stage != "overlap" && c.Stage != "converge" && c.Stage != "retire") ||
		c.StageGeneration == 0 || c.StageGeneration > clicksecMaxGeneration ||
		c.RequestedIssuerGeneration == 0 || c.RequestedIssuerGeneration > clicksecMaxGeneration ||
		!clicksecRootDigest.MatchString(c.PolicyDigest) || !clicksecRootDigest.MatchString(c.Nonce) {
		return errors.New("ClickSec root rollover control is invalid")
	}
	return nil
}

// Inspect object keys before decoding: encoding/json alone permits duplicate
// keys, including escaped spellings of the same key.
func clicksecParseRootControl(value string) (*clicksecRootControl, error) {
	if len(value) == 0 || len(value) > 1024 {
		return nil, errors.New("ClickSec root rollover control exceeds limit")
	}
	for _, b := range []byte(value) {
		if b < 32 || b > 126 {
			return nil, errors.New("ClickSec root rollover control is not printable ASCII")
		}
	}
	d := json.NewDecoder(strings.NewReader(value))
	first, err := d.Token()
	if err != nil || first != json.Delim('{') {
		return nil, errors.New("ClickSec root rollover control is not an object")
	}
	keys := map[string]bool{}
	for d.More() {
		key, err := d.Token()
		name, ok := key.(string)
		if err != nil || !ok || keys[name] {
			return nil, errors.New("ClickSec root rollover control has duplicate keys")
		}
		keys[name] = true
		var field json.RawMessage
		if err := d.Decode(&field); err != nil {
			return nil, errors.New("ClickSec root rollover control has invalid fields")
		}
	}
	if _, err := d.Token(); err != nil {
		return nil, errors.New("ClickSec root rollover control is incomplete")
	}
	if err := d.Decode(new(any)); !errors.Is(err, io.EOF) || len(keys) != 7 {
		return nil, errors.New("ClickSec root rollover control has an invalid field set")
	}
	var control clicksecRootControl
	d = json.NewDecoder(strings.NewReader(value))
	d.DisallowUnknownFields()
	if err := d.Decode(&control); err != nil {
		return nil, errors.New("ClickSec root rollover control has invalid fields")
	}
	if err := control.validate(); err != nil {
		return nil, err
	}
	return &control, nil
}

func clicksecRootOffer(settings *protobufs.OpAMPConnectionSettings) (*protobufs.OpAMPConnectionSettings, *clicksecRootControl, error) {
	if settings == nil {
		return nil, nil, nil
	}
	// Clone normalizes nil repeated messages to empty headers; inspect the
	// original input first so a malformed offer cannot cross this boundary.
	if settings.Headers != nil {
		for _, header := range settings.Headers.Headers {
			if header == nil {
				return nil, nil, errors.New("ClickSec connection offer contains a nil header")
			}
		}
	}
	clean := proto.Clone(settings).(*protobufs.OpAMPConnectionSettings)
	var control *clicksecRootControl
	if clean.Headers != nil {
		kept := make([]*protobufs.Header, 0, len(clean.Headers.Headers))
		for _, header := range clean.Headers.Headers {
			if header == nil {
				return nil, nil, errors.New("ClickSec connection offer contains a nil header")
			}
			if strings.EqualFold(header.Key, clicksecRootHeader) {
				if control != nil {
					return nil, nil, errors.New("ClickSec root rollover header is duplicated")
				}
				var err error
				control, err = clicksecParseRootControl(header.Value)
				if err != nil {
					return nil, nil, err
				}
				continue
			}
			kept = append(kept, header)
		}
		clean.Headers.Headers = kept
	}
	return clean, control, nil
}

func clicksecStripRootHeader(headers http.Header) {
	for key := range headers {
		if strings.EqualFold(key, clicksecRootHeader) {
			delete(headers, key)
		}
	}
}

// A pair belongs to one client receive loop. Capture always replaces prior
// state, including for messages without offers; Consume clears it exactly once.
type clicksecRootOfferPair struct {
	mu   sync.Mutex
	hash []byte
}

func (p *clicksecRootOfferPair) capture(hash []byte) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.hash = append([]byte(nil), hash...)
}

func (p *clicksecRootOfferPair) consume() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	hash := p.hash
	p.hash = nil
	if len(hash) != sha256.Size {
		return ""
	}
	return hex.EncodeToString(hash)
}

type clicksecRootClientProof struct {
	secure       bool
	connected    atomic.Bool
	allowReceipt atomic.Bool
}

type clicksecRootReceipt struct {
	Control      clicksecRootControl `json:"control"`
	OfferHash    string              `json:"offerHash"`
	ServerDigest string              `json:"serverDigest"`
}

// This is request/key correlation, not an issuer attestation. The API verifies
// the actual TLS leaf and signing root independently before convergence.
type clicksecRootIssued struct {
	OperationID  string `json:"operationId"`
	PolicyDigest string `json:"policyDigest"`
	Generation   uint64 `json:"generation"`
	LeafDigest   string `json:"leafDigest"`
}

type clicksecRootPersisted struct {
	Active          *clicksecRootReceipt `json:"active,omitempty"`
	Candidate       *clicksecRootReceipt `json:"candidate,omitempty"`
	History         *clicksecRootReceipt `json:"history,omitempty"`
	Issued          *clicksecRootIssued  `json:"issued,omitempty"`
	CandidateIssued *clicksecRootIssued  `json:"candidateIssued,omitempty"`
}

func (state clicksecRootPersisted) empty() bool {
	return state.Active == nil && state.Candidate == nil && state.History == nil && state.Issued == nil && state.CandidateIssued == nil
}

func clicksecRootServerDigest(server clicksecStoredServer) string {
	data, _ := json.Marshal(server)
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

func (s *Supervisor) clicksecRootCSRPath(control *clicksecRootControl) string {
	if control == nil {
		return s.clicksecCSRPath()
	}
	return filepath.Join(s.config.Storage.Directory, "clicksec_csr_"+control.OperationID+"_"+strconv.FormatUint(control.RequestedIssuerGeneration, 10)+".json")
}

func (s *Supervisor) clicksecRootNeedsCSR(control *clicksecRootControl, leafDigest string) bool {
	issued := s.clicksecRootState.Issued
	return control != nil && (issued == nil || issued.OperationID != control.OperationID || issued.PolicyDigest != control.PolicyDigest ||
		issued.Generation != control.RequestedIssuerGeneration || issued.LeafDigest != leafDigest)
}

func clicksecRootLeafDigest(certificate, key string) string {
	leaf, err := clicksecValidateClientCertificate(certificate, key)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256(leaf.Raw)
	return hex.EncodeToString(digest[:])
}

func (s *Supervisor) clicksecRootDescription(description *protobufs.AgentDescription) *protobufs.AgentDescription {
	if description == nil {
		description = &protobufs.AgentDescription{}
	}
	out := proto.Clone(description).(*protobufs.AgentDescription)
	strip := func(attributes []*protobufs.KeyValue) []*protobufs.KeyValue {
		kept := attributes[:0]
		for _, attribute := range attributes {
			if attribute != nil && attribute.Key != clicksecRootReceiptAttribute && attribute.Key != clicksecRootVersionAttribute {
				kept = append(kept, attribute)
			}
		}
		return kept
	}
	out.IdentifyingAttributes = strip(out.IdentifyingAttributes)
	out.NonIdentifyingAttributes = strip(out.NonIdentifyingAttributes)
	if !s.config.ClicksecCertificates || !s.config.Capabilities.AcceptsOpAMPConnectionSettings {
		return out
	}
	appendValue := func(key, value string) {
		out.NonIdentifyingAttributes = append(out.NonIdentifyingAttributes, &protobufs.KeyValue{Key: key, Value: &protobufs.AnyValue{Value: &protobufs.AnyValue_StringValue{StringValue: value}}})
	}
	appendValue(clicksecRootVersionAttribute, "1")
	if receipt := s.clicksecRootPublished.Load(); receipt != nil {
		wire := struct {
			clicksecRootControl
			OfferHash string `json:"offerHash"`
		}{receipt.Control, receipt.OfferHash}
		data, err := json.Marshal(wire)
		if err == nil && len(data) <= 1024 {
			appendValue(clicksecRootReceiptAttribute, string(data))
		}
	}
	return out
}

func (s *Supervisor) clicksecPublishRootReceipt(proof *clicksecRootClientProof) {
	s.clicksecRootPublished.Store(nil)
	if proof == nil || s.clicksecRootProof.Load() != proof || !proof.secure || !proof.connected.Load() || !proof.allowReceipt.Load() || s.clicksecRootState.Candidate != nil {
		return
	}
	receipt := s.clicksecRootState.Active
	if receipt == nil || receipt.ServerDigest != clicksecRootServerDigest(clicksecSnapshot(s.config.Server, s.heartbeatIntervalSeconds)) {
		return
	}
	s.clicksecRootPublished.Store(receipt)
	if client := s.opampClient; client != nil {
		if description, ok := s.agentDescription.Load().(*protobufs.AgentDescription); ok {
			if err := client.SetAgentDescription(s.clicksecRootDescription(description)); err != nil {
				s.telemetrySettings.Logger.Error("ClickSec root rollover receipt publication failed")
			}
		}
	}
}

func (s *Supervisor) clicksecReplayRootReceipt(proof *clicksecRootClientProof) {
	s.clicksecConnectionMu.Lock()
	defer s.clicksecConnectionMu.Unlock()
	if proof == nil || s.clicksecRootProof.Load() != proof || !proof.secure || !proof.connected.Load() || s.clicksecRootState.Candidate != nil || s.clicksecRootState.Active == nil {
		return
	}
	if err := s.saveClicksecConnection(); err != nil {
		s.clicksecRootPublished.Store(nil)
		s.telemetrySettings.Logger.Error("ClickSec restored root receipt persistence failed")
		return
	}
	proof.allowReceipt.Store(true)
	s.clicksecPublishRootReceipt(proof)
}

func (s *Supervisor) clicksecRootConnectionFailed(proof *clicksecRootClientProof) {
	if proof == nil || s.clicksecRootProof.Load() != proof {
		return
	}
	proof.connected.Store(false)
	s.clicksecRootPublished.Store(nil)
	if client := s.opampClient; client != nil {
		if description, ok := s.agentDescription.Load().(*protobufs.AgentDescription); ok {
			_ = client.SetAgentDescription(s.clicksecRootDescription(description))
		}
	}
}

func clicksecValidateRootState(state clicksecRootPersisted, active clicksecStoredServer, candidate *clicksecStoredServer) error {
	for _, receipt := range []*clicksecRootReceipt{state.Active, state.Candidate, state.History} {
		if receipt != nil && (receipt.Control.validate() != nil || !clicksecRootDigest.MatchString(receipt.OfferHash) || !clicksecRootDigest.MatchString(receipt.ServerDigest)) {
			return errors.New("ClickSec persisted root rollover receipt is invalid")
		}
	}
	for _, issued := range []*clicksecRootIssued{state.Issued, state.CandidateIssued} {
		if issued != nil && (!clicksecRootUUID.MatchString(issued.OperationID) || !clicksecRootDigest.MatchString(issued.PolicyDigest) || issued.Generation == 0 || issued.Generation > clicksecMaxGeneration || !clicksecRootDigest.MatchString(issued.LeafDigest)) {
			return errors.New("ClickSec persisted issuer correlation is invalid")
		}
	}
	if state.Active != nil && state.Active.ServerDigest != clicksecRootServerDigest(active) {
		return errors.New("ClickSec persisted root receipt does not match active settings")
	}
	if state.Candidate != nil && (candidate == nil || state.Candidate.ServerDigest != clicksecRootServerDigest(*candidate)) {
		return errors.New("ClickSec persisted root receipt does not match candidate settings")
	}
	return nil
}

func clicksecRootStage(stage string) int {
	switch stage {
	case "overlap":
		return 1
	case "converge":
		return 2
	case "retire":
		return 3
	}
	return 0
}

func clicksecRootAdvance(previous *clicksecRootReceipt, control *clicksecRootControl, hash string) error {
	if previous == nil || control == nil {
		return nil
	}
	if previous.Control.OperationID != control.OperationID {
		if previous.Control.Stage != "retire" || control.Stage != "overlap" {
			return errors.New("ClickSec root rollover job replaced an unfinished operation")
		}
		return nil
	}
	old := previous.Control
	if old.PolicyDigest != control.PolicyDigest || clicksecRootStage(control.Stage) < clicksecRootStage(old.Stage) ||
		(control.Stage == old.Stage && control.StageGeneration < old.StageGeneration) ||
		control.RequestedIssuerGeneration < old.RequestedIssuerGeneration ||
		(old.Nonce == control.Nonce && (old != *control || previous.OfferHash != hash)) {
		return errors.New("ClickSec root rollover offer is stale or rebound")
	}
	return nil
}

// A private root receipt cannot be accepted from a legacy state or from a
// callback without its exact paired outer offered hash.
func clicksecRootReceiptFor(control *clicksecRootControl, hash string, server clicksecStoredServer) (*clicksecRootReceipt, error) {
	if control == nil {
		return nil, nil
	}
	if !clicksecRootDigest.MatchString(hash) {
		return nil, errors.New("ClickSec root rollover offer has no paired hash")
	}
	return &clicksecRootReceipt{Control: *control, OfferHash: hash, ServerDigest: clicksecRootServerDigest(server)}, nil
}
