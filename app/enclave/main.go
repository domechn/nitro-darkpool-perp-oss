// Dark-pool perp enclave. Listens on vsock port 5005 inside the EIF, or on TCP with --dev.
// Wire: 4-byte big-endian length + UTF-8 JSON. Request {"id","method","params"} -> {"id","result"} | {"id","error"}.
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"os"
	"time"
)

const (
	maxFrame      = 4 * 1024 * 1024
	batchInterval = 15 * time.Second
)

func attestation(s *State, p M) (any, error) {
	ns, _ := p["nonce"].(string)
	if len(ns) >= 2 && ns[:2] == "0x" {
		ns = ns[2:]
	}
	nonce, err := hex.DecodeString(ns)
	if err != nil {
		return nil, errors.New("bad nonce hex")
	}
	pub := s.sk.PubKey().SerializeUncompressed()
	var doc, pcr0 []byte
	mock := s.Dev
	if s.Dev {
		// --dev: clearly marked mock document. NOT a COSE_Sign1; verify-attestation refuses it unless --allow-mock.
		pcr0 = bytes.Repeat([]byte{0x4d}, 48) // fixed non-zero fake PCR0 so the Registry accepts it in dev
		doc, _ = json.Marshal(M{"MOCK": true, "warning": "NOT A REAL NITRO ATTESTATION (enclave started with --dev)", "public_key": hx(pub), "user_data": hx(s.EncPk[:]), "nonce": hx(nonce), "pcrs": M{"0": hx(pcr0)}})
	} else if doc, pcr0, err = nsmAttest(s.EncPk[:], nonce, pub); err != nil {
		return nil, err
	}
	return M{"doc_b64": base64.StdEncoding.EncodeToString(doc), "signer_address": hx(s.Signer[:]), "enc_pubkey_hex": hex.EncodeToString(s.EncPk[:]),
		"pcr0_hex": hex.EncodeToString(pcr0), "mock": mock}, nil
}

func handle(s *State, method string, p M) (any, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p == nil {
		p = M{}
	}
	switch method {
	case "health", "info", "kms_init":
	default:
		if !s.KeysReady {
			return nil, errors.New("enclave keys not initialized (kms_init)")
		}
	}
	switch method {
	case "kms_init":
		return s.kmsInit(p)
	case "health":
		return M{"ok": true}, nil
	case "attestation":
		return attestation(s, p)
	case "info":
		if !s.KeysReady {
			return M{"keys_ready": false, "mock": s.Dev}, nil
		}
		return M{"keys_ready": true, "signer_address": hx(s.Signer[:]), "enc_pubkey_hex": hex.EncodeToString(s.EncPk[:]), "mock": s.Dev, "configured": s.Configured,
			"chain_id": s.ChainID, "vault": hx(s.Vault[:]), "index": i2s(s.IndexPx), "index_ts": s.IndexTs, "next_batch_id": fmt.Sprint(s.NextBatchID),
			"deposits_processed": fmt.Sprint(s.DepProc), "batches": len(s.Batches),
			"min_size_e8": 1, "max_value": int64(maxVal), "mmr_bp": mmrBp, "liq_fee_bp": liqFeeBp, "insurance": hx(s.Insurance[:]), "insurance_balance": i2s(s.insBalance()), "socialized_loss": i2s(s.SocLoss)}, nil
	case "restore":
		return s.restore(p)
	case "configure":
		return s.configure(p)
	case "price":
		return s.setPrice(p)
	case "deposit":
		return s.deposit(p)
	case "submit":
		return s.submit(p)
	case "mailbox":
		return s.mailbox(p)
	case "bands":
		return s.bands()
	case "rfq":
		return s.rfq(p)
	case "batches":
		return s.batches(p)
	case "batch_now": // test hook, same logic as the timer
		return s.maybeBatch(), nil
	}
	return nil, fmt.Errorf("unknown method %s", method)
}

func serve(c io.ReadWriteCloser, s *State) {
	defer c.Close()
	for {
		var hdr [4]byte
		if _, err := io.ReadFull(c, hdr[:]); err != nil {
			return
		}
		n := binary.BigEndian.Uint32(hdr[:])
		if n > maxFrame {
			return
		}
		buf := make([]byte, n)
		if _, err := io.ReadFull(c, buf); err != nil {
			return
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params M               `json:"params"`
		}
		var reply M
		dec := json.NewDecoder(bytes.NewReader(buf))
		dec.UseNumber()
		if err := dec.Decode(&req); err != nil {
			reply = M{"id": nil, "error": "bad json"}
		} else if res, err := handle(s, req.Method, req.Params); err != nil {
			reply = M{"id": req.ID, "error": err.Error()}
		} else {
			reply = M{"id": req.ID, "result": res}
		}
		out := []byte(jsonStr(reply))
		binary.BigEndian.PutUint32(hdr[:], uint32(len(out)))
		if _, err := c.Write(append(hdr[:], out...)); err != nil {
			return
		}
	}
}

func main() {
	dev := flag.Bool("dev", false, "mock attestation (local development)")
	listen := flag.String("listen", "127.0.0.1:5005", "TCP listen address")
	vport := flag.Uint("vsock-port", 0, "listen on this vsock port instead of TCP (inside the EIF)")
	devMS := flag.String("dev-ms", "", "with --dev: 32-byte hex master secret, so keys and snapshots survive a local restart")
	flag.Parse()
	s := newState(*dev)
	if *dev && *devMS != "" {
		ms, err := hex.DecodeString(*devMS)
		if err == nil {
			err = s.setKeys(ms)
		}
		if err != nil {
			fmt.Fprintln(os.Stderr, "bad -dev-ms:", err)
			os.Exit(1)
		}
	}
	if *dev {
		fmt.Fprintf(os.Stderr, "darkpool-enclave start dev=true signer=%s enc_pubkey=%x\n", hx(s.Signer[:]), s.EncPk)
	} else {
		fmt.Fprintln(os.Stderr, "darkpool-enclave start: waiting for kms_init")
	}
	go func() {
		for range time.Tick(batchInterval) {
			s.mu.Lock()
			if b := s.maybeBatch(); b != nil {
				fmt.Fprintf(os.Stderr, "batch %v built root=%v\n", b["batchId"], b["newRoot"])
			}
			s.mu.Unlock()
		}
	}()
	if *vport != 0 {
		fmt.Fprintln(os.Stderr, "listening on vsock port", *vport)
		err := vsockServe(uint32(*vport), func(c net.Conn) { serve(c, s) })
		fmt.Fprintln(os.Stderr, "vsock:", err)
		os.Exit(1)
	}
	l, err := net.Listen("tcp", *listen)
	if err != nil {
		fmt.Fprintln(os.Stderr, "listen:", err)
		os.Exit(1)
	}
	fmt.Fprintln(os.Stderr, "listening on", *listen)
	for {
		c, err := l.Accept()
		if err != nil {
			continue
		}
		go serve(c, s)
	}
}
