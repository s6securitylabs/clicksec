// Copyright S6 Studios
// SPDX-License-Identifier: AGPL-3.0-only
package supervisor

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"path/filepath"
	"testing"
	"time"
)

const clicksecTestInstance = "018fee234a517303a44173faed7d9deb"

func TestClicksecCSRHasLocalPrivateKeyAndRecoversSameRequest(t *testing.T) {
	file := filepath.Join(clicksecPrivateTestDir(t), "csr.json")
	request, err := clicksecPendingCSR(file, clicksecTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := pem.Decode([]byte(request.CSR))
	csr, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil || csr.CheckSignature() != nil {
		t.Fatal("unsigned CSR")
	}
	if csr.Subject.CommonName != "clicksec-instance-"+clicksecTestInstance {
		t.Fatal("wrong CSR identity")
	}
	if len(csr.DNSNames) != 0 || len(csr.IPAddresses) != 0 || len(csr.URIs) != 0 {
		t.Fatal("caller-controlled names")
	}
	key := csr.PublicKey.(*ecdsa.PublicKey)
	if key.Curve != elliptic.P256() {
		t.Fatal("unsupported key strength")
	}
	recovered, err := clicksecPendingCSR(file, clicksecTestInstance)
	if err != nil || *request != *recovered {
		t.Fatal("restart changed pending CSR")
	}
	if _, err := clicksecPendingCSR(file, "118fee234a517303a44173faed7d9deb"); err == nil {
		t.Fatal("rebound a foreign private key")
	}
}

func clicksecTestCertificate(t *testing.T, request *clicksecCSRState, expiry time.Time, usage []x509.ExtKeyUsage) string {
	t.Helper()
	block, _ := pem.Decode([]byte(request.CSR))
	csr, err := x509.ParseCertificateRequest(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	issuer, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "client CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(24 * time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	cert := &x509.Certificate{SerialNumber: big.NewInt(2), Subject: csr.Subject, NotBefore: time.Now().Add(-time.Minute), NotAfter: expiry, ExtKeyUsage: usage, KeyUsage: x509.KeyUsageDigitalSignature}
	der, err := x509.CreateCertificate(rand.Reader, cert, ca, csr.PublicKey, issuer)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func TestClicksecIssuedCertificateMustMatchLocalKeyAndBeCurrentClientAuth(t *testing.T) {
	request, err := clicksecPendingCSR(filepath.Join(clicksecPrivateTestDir(t), "csr.json"), clicksecTestInstance)
	if err != nil {
		t.Fatal(err)
	}
	valid := clicksecTestCertificate(t, request, time.Now().Add(time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth})
	if _, err := clicksecValidateClientCertificate(valid, request.Key); err != nil {
		t.Fatal(err)
	}
	other, _ := clicksecPendingCSR(filepath.Join(clicksecPrivateTestDir(t), "csr.json"), clicksecTestInstance)
	if _, err := clicksecValidateClientCertificate(valid, other.Key); err == nil {
		t.Fatal("accepted mismatched key")
	}
	for _, cert := range []string{"broken", clicksecTestCertificate(t, request, time.Now().Add(-time.Minute), []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}), clicksecTestCertificate(t, request, time.Now().Add(time.Hour), []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth})} {
		if _, err := clicksecValidateClientCertificate(cert, request.Key); err == nil {
			t.Fatal("accepted invalid client certificate")
		}
	}
}

func TestClicksecCertificateRenewsBeforeExpiry(t *testing.T) {
	now := time.Now()
	if !clicksecCertificateDue(&x509.Certificate{NotBefore: now.Add(-50 * time.Minute), NotAfter: now.Add(10 * time.Minute)}, now) {
		t.Fatal("late renewal")
	}
	if clicksecCertificateDue(&x509.Certificate{NotBefore: now.Add(-time.Minute), NotAfter: now.Add(59 * time.Minute)}, now) {
		t.Fatal("rotates a fresh certificate")
	}
	if !clicksecCertificateDue(nil, now) {
		t.Fatal("missing certificate does not request CSR")
	}
}
