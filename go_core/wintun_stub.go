//go:build !windows

package main

import (
	"context"
	"fmt"
)

func initPhysicalInterfaceIndex() {}

func physicalBindControl(network, address string, c interface{}) error {
	return nil
}

func runWintunVPN(ctx context.Context, conf string) error {
	return fmt.Errorf("wintun mode is only supported on Windows")
}
