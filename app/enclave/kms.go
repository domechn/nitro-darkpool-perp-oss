package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/kms"
	"github.com/aws/aws-sdk-go-v2/service/kms/types"
	"github.com/decred/dcrd/dcrec/secp256k1/v4"
	"golang.org/x/crypto/hkdf"
)

const kmsProxyPort = 8000 // parent runs vsock-proxy 8000 -> kms.<region>.amazonaws.com:443

func hkdf32(ms []byte, info string) []byte {
	out := make([]byte, 32)
	io.ReadFull(hkdf.New(sha256.New, ms, nil, []byte(info)), out)
	return out
}

// setKeys derives every long-lived enclave secret from the 32-byte master secret.
func (s *State) setKeys(ms []byte) error {
	if len(ms) != 32 {
		return errors.New("master secret must be 32 bytes")
	}
	var sk secp256k1.ModNScalar
	if overflow := sk.SetByteSlice(hkdf32(ms, "darkpool-signer-v1")); overflow || sk.IsZero() {
		return errors.New("derived signer key out of range")
	}
	s.sk = secp256k1.NewPrivateKey(&sk)
	s.Signer = addrFromPub(s.sk.PubKey())
	copy(s.encSk[:], hkdf32(ms, "darkpool-x25519-v1"))
	s.EncPk = x25519Pub(s.encSk)
	copy(s.secret[:], hkdf32(ms, "darkpool-salt-v1"))
	copy(s.stateKey[:], hkdf32(ms, "darkpool-state-v1"))
	s.KeysReady = true
	return nil
}

// kmsInit unseals (or creates) the master secret through KMS with a Nitro attestation as Recipient, so the plaintext only
// exists inside this enclave. Params come from the untrusted host: role credentials and the stored CiphertextBlob.
func (s *State) kmsInit(p M) (any, error) {
	if s.Dev {
		return nil, errors.New("kms_init is not used with --dev")
	}
	if s.KeysReady {
		return M{"signer_address": hx(s.Signer[:]), "enc_pubkey_hex": hex.EncodeToString(s.EncPk[:]), "created": false}, nil
	}
	str := func(k string) string { v, _ := p[k].(string); return v }
	region, keyID := str("region"), str("key_id")
	if region == "" || keyID == "" || str("access_key_id") == "" {
		return nil, errors.New("kms_init needs region, key_id and credentials")
	}
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, err
	}
	pubDer, _ := x509.MarshalPKIXPublicKey(&priv.PublicKey)
	doc, _, err := nsmAttest(nil, nil, pubDer)
	if err != nil {
		return nil, err
	}
	rcpt := &types.RecipientInfo{AttestationDocument: doc, KeyEncryptionAlgorithm: types.KeyEncryptionMechanismRsaesOaepSha256}
	client := kms.New(kms.Options{
		Region:      region,
		Credentials: credentials.NewStaticCredentialsProvider(str("access_key_id"), str("secret_access_key"), str("session_token")),
		HTTPClient:  &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return vsockDial(3, kmsProxyPort) }}},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var forRcpt, blob []byte
	created := false
	if c := str("ciphertext_b64"); c != "" {
		if blob, err = base64.StdEncoding.DecodeString(c); err != nil {
			return nil, errors.New("bad ciphertext_b64")
		}
		out, err := client.Decrypt(ctx, &kms.DecryptInput{CiphertextBlob: blob, KeyId: aws.String(keyID), Recipient: rcpt})
		if err != nil {
			return nil, fmt.Errorf("kms decrypt: %w", err)
		}
		forRcpt = out.CiphertextForRecipient
	} else {
		out, err := client.GenerateDataKey(ctx, &kms.GenerateDataKeyInput{KeyId: aws.String(keyID), NumberOfBytes: aws.Int32(32), Recipient: rcpt})
		if err != nil {
			return nil, fmt.Errorf("kms generate data key: %w", err)
		}
		forRcpt, blob, created = out.CiphertextForRecipient, out.CiphertextBlob, true
	}
	ms, err := openEnvelopedData(forRcpt, priv)
	if err != nil {
		return nil, err
	}
	if err := s.setKeys(ms); err != nil {
		return nil, err
	}
	return M{"ciphertext_b64": base64.StdEncoding.EncodeToString(blob), "signer_address": hx(s.Signer[:]), "enc_pubkey_hex": hex.EncodeToString(s.EncPk[:]), "created": created}, nil
}
