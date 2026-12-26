// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/open-telemetry/opamp-go/client"
	"github.com/open-telemetry/opamp-go/protobufs"
	"github.com/open-telemetry/opentelemetry-collector-contrib/cmd/opampsupervisor/supervisor/config"
	supervisorTelemetry "github.com/open-telemetry/opentelemetry-collector-contrib/cmd/opampsupervisor/supervisor/telemetry"
	"go.opentelemetry.io/collector/config/configopaque"
	"go.opentelemetry.io/collector/config/configtls"
	metricnoop "go.opentelemetry.io/otel/metric/noop"
	"google.golang.org/protobuf/proto"
)

type clicksecRolloverCSRRecorder struct {
	client.OpAMPClient
	requests     []*protobufs.ConnectionSettingsRequest
	descriptions []*protobufs.AgentDescription
}

func (c *clicksecRolloverCSRRecorder) SetAgentDescription(description *protobufs.AgentDescription) error {
	c.descriptions = append(c.descriptions, proto.Clone(description).(*protobufs.AgentDescription))
	return nil
}

func (c *clicksecRolloverCSRRecorder) Stop(context.Context) error { return nil }

func (c *clicksecRolloverCSRRecorder) RequestConnectionSettings(request *protobufs.ConnectionSettingsRequest) error {
	c.requests = append(c.requests, request)
	return nil
}

func TestClicksecNewIssuerGenerationRequestsCSRBeforeExpiry(t *testing.T) {
	// This initial regression exercises the existing offer/request seam without
	// starting a connection. It does not establish reconnect or receipt acceptance.
	directory := clicksecPrivateTestDir(t)
	oldRequest, err := clicksecPendingCSR(filepath.Join(directory, "old-csr.json"), clicksecTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	certificate := clicksecTestCertificate(t, oldRequest, time.Now().Add(72*time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth})
	leaf, err := clicksecValidateClientCertificate(certificate, oldRequest.Key)
	if err != nil || clicksecCertificateDue(leaf, time.Now()) {
		t.Fatal("fixture must have a valid certificate that is not due for renewal")
	}
	recorder := &clicksecRolloverCSRRecorder{}
	s := &Supervisor{
		runCtx:            context.Background(),
		telemetrySettings: newNopTelemetrySettings(),
		persistentState:   &persistentState{InstanceID: uuid.MustParse("018fee23-4a51-7303-a441-73faed7d9deb")},
		opampClient:       recorder,
		config: config.Supervisor{
			ClicksecCertificates: true,
			Capabilities:         config.Capabilities{AcceptsOpAMPConnectionSettings: true},
			Storage:              config.Storage{Directory: directory},
			Server: config.OpAMPServer{
				Endpoint: "https://opamp.example.test/v1/opamp",
				TLS: configtls.ClientConfig{Config: configtls.Config{
					CertPem: configopaque.String(certificate), KeyPem: configopaque.String(oldRequest.Key),
				}},
			},
		},
	}
	control := `{"version":1,"operationId":"018fee23-4a51-4303-a441-73faed7d9dea","stage":"converge","stageGeneration":2,"policyDigest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","requestedIssuerGeneration":2,"nonce":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}`
	candidate, err := s.clicksecCandidate(&protobufs.OpAMPConnectionSettings{Headers: &protobufs.Headers{Headers: []*protobufs.Header{{Key: "X-ClickSec-Root-Rollover", Value: control}}}})
	if err != nil {
		t.Fatal(err)
	}
	s.config.Server = candidate
	s.clicksecRequestCertificate()
	if len(recorder.requests) != 1 {
		t.Fatalf("new issuer generation must request a fresh CSR before expiry: got %d requests, want 1", len(recorder.requests))
	}
}

func clicksecRolloverControl(t *testing.T) clicksecRootControl {
	t.Helper()
	return clicksecRootControl{Version: 1, OperationID: "018fee23-4a51-4303-a441-73faed7d9dea", Stage: "converge", StageGeneration: 2, PolicyDigest: strings.Repeat("a", 64), RequestedIssuerGeneration: 2, Nonce: strings.Repeat("b", 64)}
}

func clicksecRolloverJSON(t *testing.T, control clicksecRootControl) string {
	t.Helper()
	data, err := json.Marshal(control)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func clicksecRolloverFixture(t *testing.T) *Supervisor {
	t.Helper()
	directory := clicksecPrivateTestDir(t)
	request, err := clicksecPendingCSR(filepath.Join(directory, "fixture-old.json"), clicksecTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	certificate := clicksecTestCertificate(t, request, time.Now().Add(72*time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth})
	metrics, err := supervisorTelemetry.NewMetrics(metricnoop.NewMeterProvider())
	if err != nil {
		t.Fatal(err)
	}
	s := &Supervisor{runCtx: context.Background(), telemetrySettings: newNopTelemetrySettings(), persistentState: &persistentState{InstanceID: uuid.MustParse("018fee23-4a51-7303-a441-73faed7d9deb")}, opampClient: &clicksecRolloverCSRRecorder{}, agentDescription: &atomic.Value{}, availableComponents: &atomic.Value{}, effectiveConfig: &atomic.Value{}, cfgState: &atomic.Value{}, doneChan: make(chan struct{}), metrics: metrics, heartbeatIntervalSeconds: 5,
		config: config.Supervisor{ClicksecCertificates: true, Capabilities: config.Capabilities{AcceptsOpAMPConnectionSettings: true}, Storage: config.Storage{Directory: directory}, Server: config.OpAMPServer{Endpoint: "https://opamp.example.test/v1/opamp", TLS: configtls.ClientConfig{Config: configtls.Config{CertPem: configopaque.String(certificate), KeyPem: configopaque.String(request.Key)}}}}}
	s.agentDescription.Store(&protobufs.AgentDescription{})
	return s
}

func TestClicksecRolloverFixtureHasEffectiveConfigState(t *testing.T) {
	s := clicksecRolloverFixture(t)
	if s.effectiveConfig == nil || s.cfgState == nil {
		t.Fatal("TLS fixture lacks the effective configuration state required before the first connection")
	}
	// The supervisor connects before it has put its first configuration together.
	// It must leave the configuration out of that message, not send an empty one.
	if message := s.createEffectiveConfigMsg(); message != nil {
		t.Fatal("supervisor reported a configuration before it had one")
	}
	s.cfgState.Store(&configState{mergedConfig: "receivers: {}\n"})
	message := s.createEffectiveConfigMsg()
	if message == nil || string(message.GetConfigMap().GetConfigMap()[""].GetBody()) != "receivers: {}\n" {
		t.Fatal("supervisor cannot publish its first configuration")
	}
}

func clicksecRolloverOffer(t *testing.T, control clicksecRootControl) *protobufs.OpAMPConnectionSettings {
	t.Helper()
	return &protobufs.OpAMPConnectionSettings{Headers: &protobufs.Headers{Headers: []*protobufs.Header{{Key: clicksecRootHeader, Value: clicksecRolloverJSON(t, control)}, {Key: "Authorization", Value: "fixture-only"}}}}
}

func TestClicksecRolloverStrictControlBoundary(t *testing.T) {
	control := clicksecRolloverControl(t)
	valid := clicksecRolloverJSON(t, control)
	for _, stage := range []string{"overlap", "converge", "retire"} {
		t.Run("valid-"+stage, func(t *testing.T) {
			c := control
			c.Stage = stage
			if _, err := clicksecParseRootControl(clicksecRolloverJSON(t, c)); err != nil {
				t.Fatal(err)
			}
		})
	}
	bad := map[string]string{
		"duplicate":         strings.Replace(valid, `"version":1`, `"version":1,"version":1`, 1),
		"escaped-duplicate": strings.Replace(valid, `"version":1`, `"version":1,"vers\u0069on":1`, 1),
		"unknown":           strings.TrimSuffix(valid, "}") + `,"extra":true}`,
		"missing":           strings.Replace(valid, `"version":1,`, "", 1),
		"fraction":          strings.Replace(valid, `"stageGeneration":2`, `"stageGeneration":2.5`, 1),
		"zero":              strings.Replace(valid, `"stageGeneration":2`, `"stageGeneration":0`, 1),
		"negative":          strings.Replace(valid, `"requestedIssuerGeneration":2`, `"requestedIssuerGeneration":-1`, 1),
		"unsafe-integer":    strings.Replace(valid, `"requestedIssuerGeneration":2`, `"requestedIssuerGeneration":9007199254740992`, 1),
		"uint-overflow":     strings.Replace(valid, `"stageGeneration":2`, `"stageGeneration":18446744073709551616`, 1),
		"uuid-version":      strings.Replace(valid, "4a51-4303", "4a51-7303", 1),
		"uuid-uppercase":    strings.Replace(valid, "73faed7d9dea", "73FAED7D9DEA", 1),
		"non-ascii":         strings.Replace(valid, strings.Repeat("b", 64), "é", 1),
		"line-break":        valid + "\n",
		"oversize":          strings.Repeat(" ", 1025) + valid,
		"trailing":          valid + "{}",
		"array":             "[" + valid + "]",
		"null":              "null",
	}
	for name, value := range bad {
		t.Run(name, func(t *testing.T) {
			if _, err := clicksecParseRootControl(value); err == nil {
				t.Fatal("accepted malformed control")
			}
		})
	}
}

func TestClicksecRolloverHeaderStrippedAndDuplicatesRefused(t *testing.T) {
	s := clicksecRolloverFixture(t)
	control := clicksecRolloverControl(t)
	offer := clicksecRolloverOffer(t, control)
	offer.Headers.Headers[0].Key = strings.ToLower(clicksecRootHeader)
	candidate, err := s.clicksecCandidate(offer)
	if err != nil {
		t.Fatal(err)
	}
	for key := range candidate.Headers {
		if strings.EqualFold(key, clicksecRootHeader) {
			t.Fatal("control escaped into outbound headers")
		}
	}
	if candidate.Headers.Get("Authorization") != "fixture-only" || len(offer.Headers.Headers) != 2 || s.clicksecRootPublished.Load() != nil {
		t.Fatal("changed credential/input or fabricated receipt")
	}
	for name, headers := range map[string][]*protobufs.Header{
		"duplicate": {offer.Headers.Headers[0], {Key: strings.ToUpper(clicksecRootHeader), Value: clicksecRolloverJSON(t, control)}},
		"nil":       {nil},
	} {
		t.Run(name, func(t *testing.T) {
			if _, _, err := clicksecRootOffer(&protobufs.OpAMPConnectionSettings{Headers: &protobufs.Headers{Headers: headers}}); err == nil {
				t.Fatal("accepted duplicate or nil header")
			}
		})
	}
	s.config.Server.Headers = http.Header{strings.ToLower(clicksecRootHeader): []string{"startup-owned"}}
	candidate, err = s.clicksecCandidate(&protobufs.OpAMPConnectionSettings{})
	if err != nil {
		t.Fatal(err)
	}
	if len(candidate.Headers) != 0 {
		t.Fatal("forwarded startup reserved header")
	}
}

func TestClicksecRolloverCSRRetainsLegacyAndBindsOperationGeneration(t *testing.T) {
	s := clicksecRolloverFixture(t)
	legacy, err := clicksecPendingCSR(s.clicksecCSRPath(), s.clicksecInstance())
	if err != nil {
		t.Fatal(err)
	}
	before, err := clicksecReadPrivate(s.clicksecCSRPath())
	if err != nil {
		t.Fatal(err)
	}
	control := clicksecRolloverControl(t)
	file := s.clicksecRootCSRPath(&control)
	request, err := clicksecPendingCSRIssuer(file, s.clicksecInstance(), &control)
	if err != nil {
		t.Fatal(err)
	}
	if request.Version != 2 || request.IssuerGeneration != 2 || request.Key == legacy.Key {
		t.Fatal("missing fresh generation-bound request")
	}
	retry, err := clicksecPendingCSRIssuer(file, s.clicksecInstance(), &control)
	if err != nil || *retry != *request {
		t.Fatal("retry changed pending key")
	}
	for _, mutate := range []func(*clicksecRootControl){func(c *clicksecRootControl) { c.RequestedIssuerGeneration = 3 }, func(c *clicksecRootControl) { c.OperationID = "018fee23-4a51-4303-a441-73faed7d9dec" }} {
		next := control
		mutate(&next)
		other, err := clicksecPendingCSRIssuer(s.clicksecRootCSRPath(&next), s.clicksecInstance(), &next)
		if err != nil || other.Key == request.Key {
			t.Fatal("reused a foreign operation/generation key")
		}
		if _, err := clicksecPendingCSRIssuer(file, s.clicksecInstance(), &next); err == nil {
			t.Fatal("rebound existing pending request")
		}
	}
	after, err := clicksecReadPrivate(s.clicksecCSRPath())
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("discarded unmatched legacy pending key")
	}
	legacyRetry, err := clicksecPendingCSR(s.clicksecCSRPath(), s.clicksecInstance())
	if err != nil || *legacyRetry != *legacy {
		t.Fatal("v1 no longer recovers")
	}
}

func TestClicksecRolloverCertificateRequiresCurrentOrPendingLocalKey(t *testing.T) {
	s := clicksecRolloverFixture(t)
	control := clicksecRolloverControl(t)
	offer := clicksecRolloverOffer(t, control)
	offer.Certificate = &protobufs.TLSCertificate{Cert: []byte(s.config.Server.TLS.CertPem)}
	candidate, err := s.clicksecCandidate(offer)
	if err != nil || candidate.TLS.KeyPem != s.config.Server.TLS.KeyPem {
		t.Fatal("initial control lost the exact accepted leaf")
	}
	request, err := clicksecPendingCSRIssuer(s.clicksecRootCSRPath(&control), s.clicksecInstance(), &control)
	if err != nil {
		t.Fatal(err)
	}
	newCertificate := clicksecTestCertificate(t, request, time.Now().Add(72*time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth})
	offer.Certificate.Cert = []byte(newCertificate)
	candidate, err = s.clicksecCandidate(offer)
	if err != nil || string(candidate.TLS.KeyPem) != request.Key {
		t.Fatal("new certificate lost its owned pending key")
	}
	other, err := clicksecPendingCSR(filepath.Join(clicksecPrivateTestDir(t), "other.json"), s.clicksecInstance())
	if err != nil {
		t.Fatal(err)
	}
	offer.Certificate.PrivateKey = []byte(other.Key)
	if _, err := s.clicksecCandidate(offer); err == nil {
		t.Fatal("accepted an unowned offered key")
	}
	if !s.clicksecRootNeedsCSR(&control, clicksecRootLeafDigest(string(s.config.Server.TLS.CertPem), string(s.config.Server.TLS.KeyPem))) {
		t.Fatal("selector alone claimed new issuance")
	}
}

func TestClicksecRolloverPerClientHashIsCopiedAndConsumedOnce(t *testing.T) {
	first, second := &clicksecRootOfferPair{}, &clicksecRootOfferPair{}
	hash := bytes.Repeat([]byte{0x11}, 32)
	first.capture(hash)
	hash[0] = 0x22
	second.capture(bytes.Repeat([]byte{0x33}, 32))
	if first.consume() != strings.Repeat("11", 32) || first.consume() != "" || second.consume() != strings.Repeat("33", 32) {
		t.Fatal("mutable, reused or cross-client offer hash")
	}
	for _, invalid := range [][]byte{nil, {1}, bytes.Repeat([]byte{1}, 33)} {
		first.capture(invalid)
		if first.consume() != "" {
			t.Fatal("accepted missing or invalid hash")
		}
	}
	first.capture(bytes.Repeat([]byte{1}, 32))
	first.capture(nil)
	if first.consume() != "" {
		t.Fatal("reused a previous message hash")
	}
	s := clicksecRolloverFixture(t)
	current, retired := &clicksecRootClientProof{}, &clicksecRootClientProof{}
	s.clicksecRootProof.Store(current)
	if err := s.clicksecAcceptOfferedConnection(context.Background(), clicksecRolloverOffer(t, clicksecRolloverControl(t)), strings.Repeat("a", 64), retired); err == nil {
		t.Fatal("queued retired-client offer")
	}
}

func TestClicksecRolloverChallengeReplayAndStageGuards(t *testing.T) {
	control := clicksecRolloverControl(t)
	previous := &clicksecRootReceipt{Control: control, OfferHash: strings.Repeat("c", 64)}
	if err := clicksecRootAdvance(previous, &control, previous.OfferHash); err != nil {
		t.Fatal(err)
	}
	if err := clicksecRootAdvance(previous, &control, strings.Repeat("d", 64)); err == nil {
		t.Fatal("same nonce rebound to a different hash")
	}
	fresh := control
	fresh.Nonce = strings.Repeat("d", 64)
	if err := clicksecRootAdvance(previous, &fresh, strings.Repeat("e", 64)); err != nil {
		t.Fatal("refused same-stage fresh certificate challenge")
	}
	for _, change := range []func(*clicksecRootControl){func(c *clicksecRootControl) { c.Stage = "overlap" }, func(c *clicksecRootControl) { c.StageGeneration = 1 }, func(c *clicksecRootControl) { c.RequestedIssuerGeneration = 1 }, func(c *clicksecRootControl) { c.PolicyDigest = strings.Repeat("f", 64) }, func(c *clicksecRootControl) { c.OperationID = "018fee23-4a51-4303-a441-73faed7d9dec" }} {
		bad := fresh
		change(&bad)
		if err := clicksecRootAdvance(previous, &bad, strings.Repeat("e", 64)); err == nil {
			t.Fatal("accepted stale or unfinished-job replacement")
		}
	}
	previous.Control.Stage = "retire"
	next := fresh
	next.OperationID = "018fee23-4a51-4303-a441-73faed7d9dec"
	next.Stage = "overlap"
	if err := clicksecRootAdvance(previous, &next, strings.Repeat("e", 64)); err != nil {
		t.Fatal(err)
	}
	if err := clicksecRootAdvance(previous, &control, previous.OfferHash); err == nil {
		t.Fatal("reopened retired operation")
	}
}

func TestClicksecRolloverPrivateReceiptSnapshotAndFingerprintBinding(t *testing.T) {
	s := clicksecRolloverFixture(t)
	control := clicksecRolloverControl(t)
	snapshot := clicksecSnapshot(s.config.Server, s.heartbeatIntervalSeconds)
	receipt, err := clicksecRootReceiptFor(&control, strings.Repeat("c", 64), snapshot)
	if err != nil {
		t.Fatal(err)
	}
	state := clicksecRootPersisted{Active: receipt, History: receipt}
	if err := clicksecValidateRootState(state, snapshot, nil); err != nil {
		t.Fatal(err)
	}
	changed := snapshot
	changed.Certificate = "changed"
	if err := clicksecValidateRootState(state, changed, nil); err == nil {
		t.Fatal("receipt survived a changed certificate snapshot")
	}
	state.Candidate = receipt
	if err := clicksecValidateRootState(state, snapshot, nil); err == nil {
		t.Fatal("candidate receipt has no candidate settings")
	}
	if _, err := clicksecRootReceiptFor(&control, "", snapshot); err == nil {
		t.Fatal("unpaired offer became a receipt")
	}
	s.clicksecRootState.Issued = &clicksecRootIssued{OperationID: control.OperationID, PolicyDigest: control.PolicyDigest, Generation: 2, LeafDigest: strings.Repeat("0", 64)}
	actual := clicksecRootLeafDigest(string(s.config.Server.TLS.CertPem), string(s.config.Server.TLS.KeyPem))
	if !s.clicksecRootNeedsCSR(&control, actual) {
		t.Fatal("forged fingerprint suppressed required CSR")
	}
	if clicksecRootLeafDigest(string(s.config.Server.TLS.CertPem), "bad-key") != "" {
		t.Fatal("invalid key acquired a leaf fingerprint")
	}
	var decoded clicksecStoredConnection
	if clicksecDecodePrivate([]byte(`{"version":1,"version":2}`), &decoded) == nil {
		t.Fatal("duplicate private receipt/version fields accepted")
	}
}

func clicksecRolloverAttribute(description *protobufs.AgentDescription, key string) string {
	for _, attribute := range description.NonIdentifyingAttributes {
		if attribute != nil && attribute.Key == key {
			return attribute.Value.GetStringValue()
		}
	}
	return ""
}

func TestClicksecRolloverDescriptionPreservesUnownedProtobufFields(t *testing.T) {
	s := &Supervisor{}
	input := &protobufs.AgentDescription{
		IdentifyingAttributes:    []*protobufs.KeyValue{{Key: "service.name", Value: &protobufs.AnyValue{Value: &protobufs.AnyValue_StringValue{StringValue: "collector"}}}},
		NonIdentifyingAttributes: []*protobufs.KeyValue{},
	}
	out := s.clicksecRootDescription(input)
	if !proto.Equal(input, out) {
		t.Fatal("changed unowned description fields")
	}
	originalWire, err := proto.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	forwardedWire, err := proto.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(originalWire, forwardedWire) {
		t.Fatal("changed unowned description wire bytes")
	}
	// Semantic equality must still detect changed or missing fields, and cloning
	// must keep mutations to the forwarded message separate from the source.
	out.IdentifyingAttributes[0].Value.Value = &protobufs.AnyValue_StringValue{StringValue: "changed"}
	if proto.Equal(input, out) || input.IdentifyingAttributes[0].Value.GetStringValue() != "collector" {
		t.Fatal("protobuf equality ignored changed fields or cloned message aliased input")
	}
	out.IdentifyingAttributes = nil
	if proto.Equal(input, out) {
		t.Fatal("protobuf equality ignored missing identifying fields")
	}
}

func TestClicksecRolloverDescriptionRefusesForwardedAndLegacyReceipts(t *testing.T) {
	s := clicksecRolloverFixture(t)
	forged := &protobufs.KeyValue{Key: clicksecRootReceiptAttribute, Value: &protobufs.AnyValue{Value: &protobufs.AnyValue_StringValue{StringValue: "forged"}}}
	input := &protobufs.AgentDescription{IdentifyingAttributes: []*protobufs.KeyValue{forged}, NonIdentifyingAttributes: []*protobufs.KeyValue{forged}}
	out := s.clicksecRootDescription(input)
	if len(out.IdentifyingAttributes) != 0 || clicksecRolloverAttribute(out, clicksecRootReceiptAttribute) != "" || clicksecRolloverAttribute(out, clicksecRootVersionAttribute) != "1" {
		t.Fatal("forwarded an unowned receipt")
	}
	if len(input.IdentifyingAttributes) != 1 || len(input.NonIdentifyingAttributes) != 1 {
		t.Fatal("mutated forwarded source")
	}
	s.config.ClicksecCertificates = false
	out = s.clicksecRootDescription(input)
	if clicksecRolloverAttribute(out, clicksecRootVersionAttribute) != "" || clicksecRolloverAttribute(out, clicksecRootReceiptAttribute) != "" {
		t.Fatal("legacy supervisor fabricated capability/receipt")
	}
}

func TestClicksecRolloverRestoredReceiptRequiresCurrentConnectionAndPublication(t *testing.T) {
	s := clicksecRolloverFixture(t)
	control := clicksecRolloverControl(t)
	receipt, err := clicksecRootReceiptFor(&control, strings.Repeat("c", 64), clicksecSnapshot(s.config.Server, s.heartbeatIntervalSeconds))
	if err != nil {
		t.Fatal(err)
	}
	s.clicksecRootState = clicksecRootPersisted{Active: receipt, History: receipt}
	if err := s.saveClicksecConnection(); err != nil {
		t.Fatal(err)
	}
	restored := clicksecRolloverFixture(t)
	restored.config.Storage = s.config.Storage
	if err := restored.loadClicksecConnection(); err != nil {
		t.Fatal(err)
	}
	if restored.clicksecRootPublished.Load() != nil || clicksecRolloverAttribute(restored.clicksecRootDescription(&protobufs.AgentDescription{}), clicksecRootReceiptAttribute) != "" {
		t.Fatal("disk-only receipt acquired authority")
	}
	proof := &clicksecRootClientProof{secure: true}
	restored.clicksecRootProof.Store(proof)
	restored.clicksecReplayRootReceipt(proof)
	if restored.clicksecRootPublished.Load() != nil {
		t.Fatal("unconfirmed connection published receipt")
	}
	proof.connected.Store(true)
	restored.clicksecReplayRootReceipt(proof)
	if restored.clicksecRootPublished.Load() == nil {
		t.Fatal("confirmed private promotion did not publish")
	}
	wire := clicksecRolloverAttribute(restored.clicksecRootDescription(&protobufs.AgentDescription{}), clicksecRootReceiptAttribute)
	var fields map[string]json.RawMessage
	if json.Unmarshal([]byte(wire), &fields) != nil || len(fields) != 8 || fields["serverDigest"] != nil || !strings.Contains(wire, receipt.OfferHash) {
		t.Fatal("wire receipt leaked private snapshot or omitted hash")
	}
	restored.clicksecRootConnectionFailed(proof)
	if restored.clicksecRootPublished.Load() != nil {
		t.Fatal("failed connection retained receipt")
	}
}

func TestClicksecRolloverPersistenceRefusalKeepsReceiptUnpublished(t *testing.T) {
	s := clicksecRolloverFixture(t)
	control := clicksecRolloverControl(t)
	receipt, err := clicksecRootReceiptFor(&control, strings.Repeat("c", 64), clicksecSnapshot(s.config.Server, s.heartbeatIntervalSeconds))
	if err != nil {
		t.Fatal(err)
	}
	s.clicksecRootState = clicksecRootPersisted{Active: receipt, History: receipt}
	proof := &clicksecRootClientProof{secure: true}
	proof.connected.Store(true)
	s.clicksecRootProof.Store(proof)
	if err := os.WriteFile(s.clicksecConnectionPath(), []byte("owned-but-unacceptable-mode"), 0644); err != nil {
		t.Fatal(err)
	}
	// WriteFile's creation mode is filtered by umask; pin the rejected mode.
	if err := os.Chmod(s.clicksecConnectionPath(), 0644); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(s.clicksecConnectionPath()); err != nil || info.Mode().Perm() != 0644 {
		t.Fatalf("fixture did not create the rejected mode: info=%v err=%v", info, err)
	}
	s.clicksecReplayRootReceipt(proof)
	if proof.allowReceipt.Load() || s.clicksecRootPublished.Load() != nil {
		t.Fatal("failed persistence permitted receipt")
	}
}

func clicksecRolloverMockTLS(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	return server
}

func clicksecRolloverTLSFixture(t *testing.T, server *httptest.Server) *Supervisor {
	t.Helper()
	s := clicksecRolloverFixture(t)
	s.config.Server.Endpoint = server.URL
	s.config.Server.TLS.CAPem = configopaque.String(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))
	s.runCtx, s.runCtxCancel = context.WithCancel(context.Background())
	t.Cleanup(func() { s.runCtxCancel(); _ = s.stopOpAMPClient(); s.clicksecStopWorkers() })
	return s
}

func clicksecRolloverMockResponse(writer http.ResponseWriter, request *http.Request) (*protobufs.AgentToServer, bool) {
	data, err := io.ReadAll(io.LimitReader(request.Body, 1024*1024))
	if err != nil {
		writer.WriteHeader(400)
		return nil, false
	}
	message := &protobufs.AgentToServer{}
	if proto.Unmarshal(data, message) != nil {
		writer.WriteHeader(400)
		return nil, false
	}
	return message, true
}

func TestClicksecRolloverPairedOfferTLSReconnectPromotesBeforeReceipt(t *testing.T) {
	control := clicksecRolloverControl(t)
	offer := clicksecRolloverOffer(t, control)
	hash := bytes.Repeat([]byte{0x77}, 32)
	receipts := make(chan string, 8)
	failures := make(chan string, 8)
	var first atomic.Bool
	server := clicksecRolloverMockTLS(t, func(writer http.ResponseWriter, request *http.Request) {
		message, ok := clicksecRolloverMockResponse(writer, request)
		if !ok {
			return
		}
		if request.Header.Get(clicksecRootHeader) != "" {
			select {
			case failures <- "reserved header reached HTTP":
			default:
			}
		}
		if message.Capabilities&uint64(protobufs.AgentCapabilities_AgentCapabilities_ReportsConnectionSettingsStatus) != 0 {
			select {
			case failures <- "queued status capability enabled":
			default:
			}
		}
		if message.AgentDescription != nil {
			if receipt := clicksecRolloverAttribute(message.AgentDescription, clicksecRootReceiptAttribute); receipt != "" {
				select {
				case receipts <- receipt:
				default:
				}
			}
		}
		response := &protobufs.ServerToAgent{InstanceUid: message.InstanceUid}
		if first.CompareAndSwap(false, true) {
			response.ConnectionSettings = &protobufs.ConnectionSettingsOffers{Hash: hash, Opamp: offer}
		}
		data, _ := proto.Marshal(response)
		writer.Header().Set("Content-Type", "application/x-protobuf")
		_, _ = writer.Write(data)
	})
	s := clicksecRolloverTLSFixture(t, server)
	if err := s.startOpAMPClient(); err != nil {
		t.Fatal(err)
	}
	select {
	case problem := <-failures:
		t.Fatal(problem)
	case wire := <-receipts:
		if !strings.Contains(wire, hex.EncodeToString(hash)) {
			t.Fatal("published wrong paired hash")
		}
		data, err := clicksecReadPrivate(s.clicksecConnectionPath())
		if err != nil {
			t.Fatal(err)
		}
		var state clicksecStoredConnection
		if clicksecDecodePrivate(data, &state) != nil || state.Version != 2 || state.Candidate != nil || state.Root == nil || state.Root.Active == nil || state.Root.Active.OfferHash != hex.EncodeToString(hash) {
			t.Fatal("receipt preceded durable active promotion")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("mock verified TLS reconnect never produced applied receipt")
	}
}

func TestClicksecRolloverFailedTLSCandidateRollsBackWithoutNewReceipt(t *testing.T) {
	good := clicksecRolloverMockTLS(t, func(writer http.ResponseWriter, request *http.Request) {
		message, ok := clicksecRolloverMockResponse(writer, request)
		if !ok {
			return
		}
		data, _ := proto.Marshal(&protobufs.ServerToAgent{InstanceUid: message.InstanceUid})
		writer.Header().Set("Content-Type", "application/x-protobuf")
		_, _ = writer.Write(data)
	})
	bad := clicksecRolloverMockTLS(t, func(writer http.ResponseWriter, request *http.Request) { writer.WriteHeader(503) })
	s := clicksecRolloverTLSFixture(t, good)
	control := clicksecRolloverControl(t)
	offer := clicksecRolloverOffer(t, control)
	offer.DestinationEndpoint = bad.URL
	oldEndpoint, oldKey := s.config.Server.Endpoint, s.config.Server.TLS.KeyPem
	if err := s.applyClicksecOfferedConnection(offer, strings.Repeat("d", 64), nil); err == nil {
		t.Fatal("accepted candidate without authenticated OpAMP connection")
	}
	if s.config.Server.Endpoint != oldEndpoint || s.config.Server.TLS.KeyPem != oldKey || s.clicksecRootPublished.Load() != nil {
		t.Fatal("rollback changed active key or acknowledged candidate")
	}
	data, err := clicksecReadPrivate(s.clicksecConnectionPath())
	if err != nil {
		t.Fatal(err)
	}
	var state clicksecStoredConnection
	if clicksecDecodePrivate(data, &state) != nil || state.Candidate != nil || state.Active.Server.Endpoint != oldEndpoint {
		t.Fatal("rollback did not preserve active private state")
	}
}
