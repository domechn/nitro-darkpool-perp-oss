//go:build linux

package main

import (
	"errors"
	"fmt"

	"github.com/hf/nsm"
	"github.com/hf/nsm/request"
)

// nsmAttest asks /dev/nsm for an attestation document: public_key = signer key, user_data = X25519 enc pubkey, nonce echoed.
func nsmAttest(userData, nonce, publicKey []byte) (doc, pcr0 []byte, err error) {
	sess, err := nsm.OpenDefaultSession()
	if err != nil {
		return nil, nil, fmt.Errorf("cannot open /dev/nsm (not inside a Nitro Enclave? use --dev): %w", err)
	}
	defer sess.Close()
	r, err := sess.Send(&request.Attestation{Nonce: nonce, UserData: userData, PublicKey: publicKey})
	if err != nil {
		return nil, nil, err
	}
	if r.Attestation == nil || r.Attestation.Document == nil {
		return nil, nil, errors.New("nsm: no attestation document in response")
	}
	p, err := sess.Send(&request.DescribePCR{Index: 0})
	if err != nil || p.DescribePCR == nil {
		return nil, nil, fmt.Errorf("nsm describe pcr: %v", err)
	}
	return r.Attestation.Document, p.DescribePCR.Data, nil
}
