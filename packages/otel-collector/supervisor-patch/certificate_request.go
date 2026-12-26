// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"os"
	"regexp"
	"time"
)

type clicksecCSRState struct {
	Version          int    `json:"version"`
	Instance         string `json:"instance"`
	CSR              string `json:"csr"`
	Key              string `json:"key"`
	IssuerGeneration uint64 `json:"issuerGeneration,omitempty"`
	OperationID      string `json:"operationId,omitempty"`
	PolicyDigest     string `json:"policyDigest,omitempty"`
}

var clicksecInstancePattern = regexp.MustCompile(`^[0-9a-f]{32}$`)

func clicksecDecodePrivate(data []byte, value any) error {
	if err := clicksecRejectDuplicateJSON(data); err != nil {
		return errors.New("Invalid ClickSec duplicate or malformed private state")
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return errors.New("Invalid ClickSec connection state")
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return errors.New("Invalid ClickSec trailing connection state")
	}
	return nil
}

func clicksecPendingCSR(file, instance string) (*clicksecCSRState, error) {
	return clicksecPendingCSRIssuer(file, instance, nil)
}

func clicksecPendingCSRIssuer(file, instance string, control *clicksecRootControl) (*clicksecCSRState, error) {
	if control != nil {
		if err := control.validate(); err != nil {
			return nil, err
		}
	}
	if !clicksecInstancePattern.MatchString(instance) {
		return nil, errors.New("Invalid ClickSec CSR instance")
	}
	data, err := clicksecReadPrivate(file)
	if err == nil {
		var state clicksecCSRState
		if err := clicksecDecodePrivate(data, &state); err != nil {
			return nil, err
		}
		if state.Instance != instance || (control == nil && (state.Version != 1 || state.IssuerGeneration != 0 || state.OperationID != "" || state.PolicyDigest != "")) ||
			(control != nil && (state.Version != 2 || state.IssuerGeneration != control.RequestedIssuerGeneration || state.OperationID != control.OperationID || state.PolicyDigest != control.PolicyDigest)) {
			return nil, errors.New("ClickSec CSR identity mismatch")
		}
		block, rest := pem.Decode([]byte(state.CSR))
		if block == nil || block.Type != "CERTIFICATE REQUEST" || len(bytes.TrimSpace(rest)) != 0 {
			return nil, errors.New("Invalid stored ClickSec CSR")
		}
		csr, err := x509.ParseCertificateRequest(block.Bytes)
		if err != nil || csr.CheckSignature() != nil || csr.Subject.CommonName != "clicksec-instance-"+instance {
			return nil, errors.New("Invalid stored ClickSec CSR identity")
		}
		keyBlock, _ := pem.Decode([]byte(state.Key))
		if keyBlock == nil {
			return nil, errors.New("Invalid stored ClickSec CSR key")
		}
		key, err := x509.ParsePKCS8PrivateKey(keyBlock.Bytes)
		if err != nil {
			return nil, errors.New("Invalid stored ClickSec CSR key")
		}
		private, ok := key.(*ecdsa.PrivateKey)
		public, publicOK := csr.PublicKey.(*ecdsa.PublicKey)
		if !ok || !publicOK || private.Curve != elliptic.P256() || !private.PublicKey.Equal(public) {
			return nil, errors.New("Stored ClickSec CSR key mismatch")
		}
		return &state, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "clicksec-instance-" + instance}}, key)
	if err != nil {
		return nil, err
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	state := &clicksecCSRState{Version: 1, Instance: instance, CSR: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der})), Key: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))}
	if control != nil {
		if err := control.validate(); err != nil {
			return nil, err
		}
		state.Version, state.IssuerGeneration, state.OperationID, state.PolicyDigest = 2, control.RequestedIssuerGeneration, control.OperationID, control.PolicyDigest
	}
	data, err = json.Marshal(state)
	if err != nil {
		return nil, err
	}
	if err := clicksecWritePrivate(file, data); err != nil {
		return nil, err
	}
	return state, nil
}

func clicksecValidateClientCertificate(certificate, key string) (*x509.Certificate, error) {
	pair, err := tls.X509KeyPair([]byte(certificate), []byte(key))
	if err != nil || len(pair.Certificate) == 0 {
		return nil, errors.New("Invalid ClickSec issued client key pair")
	}
	leaf, err := x509.ParseCertificate(pair.Certificate[0])
	if err != nil {
		return nil, errors.New("Invalid ClickSec issued client certificate")
	}
	now := time.Now()
	if leaf.IsCA || now.Before(leaf.NotBefore) || !now.Before(leaf.NotAfter) || leaf.KeyUsage&x509.KeyUsageDigitalSignature == 0 {
		return nil, errors.New("ClickSec issued client certificate is not current")
	}
	clientAuth := false
	for _, usage := range leaf.ExtKeyUsage {
		if usage == x509.ExtKeyUsageClientAuth {
			clientAuth = true
		}
	}
	if !clientAuth {
		return nil, errors.New("ClickSec issued certificate does not permit client authentication")
	}
	return leaf, nil
}

func clicksecCertificateDue(certificate *x509.Certificate, now time.Time) bool {
	if certificate == nil {
		return true
	}
	remaining := certificate.NotAfter.Sub(now)
	threshold := certificate.NotAfter.Sub(certificate.NotBefore) / 3
	if threshold > 24*time.Hour {
		threshold = 24 * time.Hour
	}
	return remaining <= threshold
}
