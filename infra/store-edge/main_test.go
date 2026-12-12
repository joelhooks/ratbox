package main

import (
	"crypto/tls"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEndpoint(t *testing.T) {
	for _, pair := range [][2]string{{"0.0.0.0", "10.0.0.2"}, {"10.0.0.1", "10.0.0.1"}, {"10.0.0.1", "192.0.2.2"}, {"example.invalid", "10.0.0.2"}, {"10.0.0.1", "::1"}} {
		if _, err := service(pair[0], pair[1]); err == nil {
			t.Fatalf("unexpected endpoint %v", pair)
		}
	}
	srv, err := service("10.0.0.1", "10.0.0.2")
	if err != nil {
		t.Fatal(err)
	}
	if srv.TLSConfig.MinVersion != tls.VersionTLS13 || srv.Addr != "10.0.0.1:19234" {
		t.Fatal("incorrect edge listener")
	}
}

func TestStorageLayout(t *testing.T) {
	root := "/ratbox-originals"
	object := root + "/originals/" + strings.Repeat("a1", 32)
	for _, path := range []string{root, root + "/", object} {
		if !permitted(path) {
			t.Fatalf("rejected %q", path)
		}
	}
	for _, path := range []string{"/", root + "-other", root + "/other", root + "/originals/", root + "/originals/short", object + "/part", object[:len(object)-1] + "g", root + "/../other"} {
		if permitted(path) {
			t.Fatalf("accepted %q", path)
		}
	}
}
func TestForwardingBoundary(t *testing.T) {
	srv, err := service("10.0.0.1", "10.0.0.2")
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct{ method, path, peer, upgrade string }{
		{"GET", "/ratbox-originals", "10.0.0.3:1234", ""},
		{"DELETE", "/other", "10.0.0.2:6789", ""},
		{"GET", "/ratbox-originals", "10.0.0.2:6789", "websocket"},
		{"GET", "https://example.invalid/ratbox-originals", "10.0.0.2:6789", ""},
		{"CONNECT", "/ratbox-originals", "10.0.0.2:6789", ""},
	}
	for _, c := range cases {
		req := httptest.NewRequest(c.method, c.path, nil)
		req.RemoteAddr = c.peer
		req.Header.Set("Upgrade", c.upgrade)
		rec := httptest.NewRecorder()
		srv.Handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNotFound {
			t.Fatalf("unexpected result %v for %v", rec.Code, c)
		}
	}
}
