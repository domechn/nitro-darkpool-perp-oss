//go:build !linux

package main

import "errors"

func nsmAttest(_, _, _ []byte) ([]byte, []byte, error) {
	return nil, nil, errors.New("NSM only exists on Linux enclaves; run with --dev")
}
