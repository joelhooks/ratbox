package main

import (
	"crypto/tls"
	"encoding/hex"
	"errors"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"os"
	"strings"
	"time"
)

func permitted(path string) bool {
	if path == "/ratbox-originals" || path == "/ratbox-originals/" {
		return true
	}
	key, ok := strings.CutPrefix(path, "/ratbox-originals/originals/")
	if !ok || len(key) != 64 || key != strings.ToLower(key) {
		return false
	}
	_, err := hex.DecodeString(key)
	return err == nil
}

func service(listen, peer string) (*http.Server, error) {
	private := func(ip netip.Addr) bool {
		return ip.Is4() && (ip.IsPrivate() || netip.MustParsePrefix("100.64.0.0/10").Contains(ip))
	}
	client, err := netip.ParseAddr(peer)
	if err != nil || !private(client) {
		return nil, errors.New("expected private peer")
	}
	local, err := netip.ParseAddr(listen)
	if err != nil || !private(local) || client == local {
		return nil, errors.New("expected distinct private addresses")
	}
	target := &url.URL{Scheme: "http", Host: "127.0.0.1:19233"}
	api := httputil.NewSingleHostReverseProxy(target)
	api.Transport = &http.Transport{Proxy: nil, ResponseHeaderTimeout: 120 * time.Second, IdleConnTimeout: 30 * time.Second}
	api.ErrorLog = log.New(os.Stderr, "store: ", 0)
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		from, err := netip.ParseAddrPort(r.RemoteAddr)
		if err != nil || from.Addr() != client || !permitted(r.URL.Path) || r.Method == "CONNECT" || r.Header.Get("Upgrade") != "" || r.URL.IsAbs() {
			http.NotFound(w, r)
			return
		}
		api.ServeHTTP(w, r)
	})
	return &http.Server{Addr: net.JoinHostPort(local.String(), "19234"), TLSConfig: &tls.Config{MinVersion: tls.VersionTLS13}, Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second}, nil
}

func main() {
	server, err := service(os.Getenv("RATBOX_LISTEN"), os.Getenv("RATBOX_PEER"))
	if err != nil {
		log.Fatal(err)
	}
	if err := server.ListenAndServeTLS("/tls/edge.crt", "/tls/edge.key"); err != nil {
		log.Fatal("Ratbox storage listener unavailable")
	}
}
