package main

import "testing"

func TestListenNetworkIPv4ByDefault(t *testing.T) {
	if got := listenNetwork(false); got != "tcp4" {
		t.Fatalf("default listen network = %q, want tcp4 (IPv4 only)", got)
	}
	if got := listenNetwork(true); got != "tcp" {
		t.Fatalf("listen network with IPv6 enabled = %q, want tcp (dual-stack)", got)
	}
}
