//go:build windows

package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"log"
	"net"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"unsafe"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun"
)

const (
	ipUnicastIf       = 31
	createNoWindow    = 0x08000000
	wintunAdapterName = "RTpTUN"
)

var (
	iphlpapiDLL      = syscall.NewLazyDLL("iphlpapi.dll")
	procGetBestIface = iphlpapiDLL.NewProc("GetBestInterface")
	physicalIfIndex  atomic.Uint32
)

func initPhysicalInterfaceIndex() {
	// 1.1.1.1 in network byte order
	var idx uint32
	r1, _, _ := procGetBestIface.Call(uintptr(0x01010101), uintptr(unsafe.Pointer(&idx)))
	if r1 == 0 && idx != 0 {
		physicalIfIndex.Store(idx)
		log.Printf("[TUN] Физический интерфейс по умолчанию: ifIndex=%d", idx)
	}
}

func physicalBindControl(network, address string, c syscall.RawConn) error {
	ifIdx := physicalIfIndex.Load()
	if ifIdx == 0 {
		return nil
	}
	if strings.HasPrefix(address, "127.") || strings.HasPrefix(address, "[::1]") {
		return nil
	}
	if strings.Contains(network, "6") {
		return nil
	}
	var buf [4]byte
	binary.BigEndian.PutUint32(buf[:], ifIdx)
	val := *(*int32)(unsafe.Pointer(&buf[0]))
	var setErr error
	if err := c.Control(func(fd uintptr) {
		setErr = syscall.SetsockoptInt(syscall.Handle(fd), syscall.IPPROTO_IP, ipUnicastIf, int(val))
	}); err != nil {
		return err
	}
	return setErr
}

func runHiddenCmd(name string, args ...string) (string, error) {
	cmd := exec.Command(name, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: createNoWindow}
	out, err := cmd.CombinedOutput()
	return strings.TrimSpace(string(out)), err
}

func runWintunVPN(ctx context.Context, conf string) error {
	cfg, err := parseWgQuick(conf)
	if err != nil {
		return err
	}
	if len(cfg.addresses) == 0 {
		return fmt.Errorf("в WireGuard-конфиге отсутствует Address")
	}

	tunDev, err := tun.CreateTUN(wintunAdapterName, cfg.mtu)
	if err != nil {
		return fmt.Errorf("CreateTUN (нужны права Администратора и wintun.dll): %w", err)
	}

	dev := device.NewDevice(tunDev, conn.NewDefaultBind(), device.NewLogger(device.LogLevelError, "[WG-TUN] "))
	if err := dev.IpcSet(cfg.ipcRequest()); err != nil {
		dev.Close()
		return fmt.Errorf("IpcSet: %w", err)
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return fmt.Errorf("Up: %w", err)
	}

	ipStr := cfg.addresses[0].String()
	if out, err := runHiddenCmd("netsh", "interface", "ip", "set", "address",
		"name="+wintunAdapterName, "source=static", "addr="+ipStr, "mask=255.255.255.255"); err != nil {
		dev.Close()
		return fmt.Errorf("netsh set address (%s): %w", out, err)
	}

	if len(cfg.dns) > 0 {
		_, _ = runHiddenCmd("netsh", "interface", "ip", "set", "dns",
			"name="+wintunAdapterName, "source=static", "addr="+cfg.dns[0].String(), "register=none")
	}
	_, _ = runHiddenCmd("netsh", "interface", "ipv4", "set", "subinterface",
		wintunAdapterName, "mtu="+strconv.Itoa(cfg.mtu), "store=active")

	iface, err := net.InterfaceByName(wintunAdapterName)
	if err != nil {
		dev.Close()
		return fmt.Errorf("InterfaceByName(%s): %w", wintunAdapterName, err)
	}
	ifStr := strconv.Itoa(iface.Index)

	if out, err := runHiddenCmd("route", "add", "0.0.0.0", "mask", "128.0.0.0", "0.0.0.0", "if", ifStr, "metric", "5"); err != nil {
		dev.Close()
		return fmt.Errorf("route add 0/1 (%s): %w", out, err)
	}
	if out, err := runHiddenCmd("route", "add", "128.0.0.0", "mask", "128.0.0.0", "0.0.0.0", "if", ifStr, "metric", "5"); err != nil {
		_, _ = runHiddenCmd("route", "delete", "0.0.0.0", "mask", "128.0.0.0", "if", ifStr)
		dev.Close()
		return fmt.Errorf("route add 128/1 (%s): %w", out, err)
	}

	log.Printf("[TUN] Wintun поднят (IP=%s, MTU=%d, ifIndex=%d) — весь трафик направлен в туннель", ipStr, cfg.mtu, iface.Index)

	<-ctx.Done()

	_, _ = runHiddenCmd("route", "delete", "0.0.0.0", "mask", "128.0.0.0", "if", ifStr)
	_, _ = runHiddenCmd("route", "delete", "128.0.0.0", "mask", "128.0.0.0", "if", ifStr)
	dev.Close()
	log.Println("[TUN] Wintun остановлен, маршруты очищены")
	return nil
}
