//go:build linux

package main

import (
	"net"
	"os"

	"golang.org/x/sys/unix"
)

// vsockConn adapts a vsock socket to net.Conn; net.FileConn does not accept AF_VSOCK.
type vsockConn struct{ *os.File }

type vsockAddr struct{}

func (vsockAddr) Network() string      { return "vsock" }
func (vsockAddr) String() string       { return "vsock" }
func (vsockConn) LocalAddr() net.Addr  { return vsockAddr{} }
func (vsockConn) RemoteAddr() net.Addr { return vsockAddr{} }

func vsockDial(cid, port uint32) (net.Conn, error) {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	if err := unix.Connect(fd, &unix.SockaddrVM{CID: cid, Port: port}); err != nil {
		unix.Close(fd)
		return nil, err
	}
	unix.SetNonblock(fd, true)
	return vsockConn{os.NewFile(uintptr(fd), "vsock")}, nil
}

func vsockServe(port uint32, handle func(net.Conn)) error {
	fd, err := unix.Socket(unix.AF_VSOCK, unix.SOCK_STREAM|unix.SOCK_CLOEXEC, 0)
	if err != nil {
		return err
	}
	if err := unix.Bind(fd, &unix.SockaddrVM{CID: unix.VMADDR_CID_ANY, Port: port}); err != nil {
		return err
	}
	if err := unix.Listen(fd, 64); err != nil {
		return err
	}
	for {
		nfd, _, err := unix.Accept4(fd, unix.SOCK_CLOEXEC)
		if err != nil {
			continue
		}
		unix.SetNonblock(nfd, true)
		go handle(vsockConn{os.NewFile(uintptr(nfd), "vsock")})
	}
}
