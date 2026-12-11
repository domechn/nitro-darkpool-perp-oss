#!/bin/sh
ip link set lo up || true
socat VSOCK-LISTEN:5005,fork TCP:127.0.0.1:5005 &
exec /usr/local/bin/stub-enclave
