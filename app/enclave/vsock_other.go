//go:build !linux

package main

import (
	"errors"
	"net"
)

func vsockDial(_, _ uint32) (net.Conn, error) { return nil, errors.New("vsock needs Linux") }

func vsockServe(_ uint32, _ func(net.Conn)) error {
	return errors.New("vsock needs Linux; use --listen")
}
