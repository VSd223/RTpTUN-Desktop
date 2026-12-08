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

func isVirtualOrVPNInterfaceName(name string) bool {
	lower := strings.ToLower(name)
	for _, kw := range []string{
		"rtptun", "wintun", "wireguard", "amnezia", "openvpn", "tap-windows",
		"tap", "tun", "vpn", "radmin", "hamachi", "zerotier", "tailscale",
		"warp", "cloudflare", "sing-box", "clash", "v2ray", "nekoray",
		"outline", "proton", "mullvad", "nord", "kaspersky", "adguard",
		"hyper-v", "vethernet", "vmware", "virtualbox", "loopback",
	} {
		if strings.Contains(lower, kw) {
			return true
		}
	}
	return false
}

func interfaceHasIPv4(iface net.Interface) bool {
	if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
		return false
	}
	addrs, err := iface.Addrs()
	if err != nil {
		return false
	}
	for _, a := range addrs {
		ipNet, ok := a.(*net.IPNet)
		if !ok || ipNet.IP == nil {
			continue
		}
		ip4 := ipNet.IP.To4()
		if ip4 != nil && !ip4.IsLoopback() && !ip4.IsLinkLocalUnicast() {
			return true
		}
	}
	return false
}

func initPhysicalInterfaceIndex() {
	var idx uint32
	r1, _, _ := procGetBestIface.Call(uintptr(0x01010101), uintptr(unsafe.Pointer(&idx)))
	if r1 == 0 && idx != 0 {
		if iface, err := net.InterfaceByIndex(int(idx)); err == nil && !isVirtualOrVPNInterfaceName(iface.Name) && interfaceHasIPv4(*iface) {
			physicalIfIndex.Store(idx)
			log.Printf("[TUN] Физический интерфейс по умолчанию: %s (ifIndex=%d)", iface.Name, idx)
			return
		} else if err == nil {
			log.Printf("[TUN] GetBestInterface выбрал виртуальный/VPN интерфейс %q (ifIndex=%d), ищу физический адаптер...", iface.Name, idx)
		}
	}

	ifaces, err := net.Interfaces()
	if err == nil {
		for _, iface := range ifaces {
			if !isVirtualOrVPNInterfaceName(iface.Name) && interfaceHasIPv4(iface) {
				physicalIfIndex.Store(uint32(iface.Index))
				log.Printf("[TUN] Физический интерфейс (fallback): %s (ifIndex=%d)", iface.Name, iface.Index)
				return
			}
		}
	}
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

func setupWintunRoutes(ipStr, dnsStr string, mtu int) (string, error) {
	if out, err := runHiddenCmd("netsh", "interface", "ip", "set", "address",
		"name="+wintunAdapterName, "source=static", "addr="+ipStr, "mask=255.255.255.255"); err != nil {
		return "", fmt.Errorf("netsh set address (%s): %w", out, err)
	}
	if dnsStr != "" {
		_, _ = runHiddenCmd("netsh", "interface", "ip", "set", "dns",
			"name="+wintunAdapterName, "source=static", "addr="+dnsStr, "register=none")
	}
	_, _ = runHiddenCmd("netsh", "interface", "ipv4", "set", "subinterface",
		wintunAdapterName, "mtu="+strconv.Itoa(mtu), "store=active")

	_, _ = runHiddenCmd("netsh", "interface", "ipv4", "set", "interface",
		wintunAdapterName, "metric=5")

	iface, err := net.InterfaceByName(wintunAdapterName)
	if err != nil {
		return "", fmt.Errorf("InterfaceByName(%s): %w", wintunAdapterName, err)
	}
	ifStr := strconv.Itoa(iface.Index)

	// Очищаем возможные старые маршруты только нашего адаптера RTpTUN (не трогая чужие VPN)
	cleanupWintunRoutes(ifStr)

	if out, err := runHiddenCmd("route", "add", "0.0.0.0", "mask", "128.0.0.0", "0.0.0.0", "if", ifStr, "metric", "5"); err != nil {
		return "", fmt.Errorf("route add 0/1 (%s): %w", out, err)
	}
	if out, err := runHiddenCmd("route", "add", "128.0.0.0", "mask", "128.0.0.0", "0.0.0.0", "if", ifStr, "metric", "5"); err != nil {
		_, _ = runHiddenCmd("route", "delete", "0.0.0.0", "mask", "128.0.0.0", "if", ifStr)
		return "", fmt.Errorf("route add 128/1 (%s): %w", out, err)
	}
	return ifStr, nil
}

func cleanupWintunRoutes(ifStr string) {
	if ifStr == "" {
		return
	}
	_, _ = runHiddenCmd("route", "delete", "0.0.0.0", "mask", "128.0.0.0", "if", ifStr)
	_, _ = runHiddenCmd("route", "delete", "128.0.0.0", "mask", "128.0.0.0", "if", ifStr)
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
	dnsStr := ""
	if len(cfg.dns) > 0 {
		dnsStr = cfg.dns[0].String()
	}
	ifStr, err := setupWintunRoutes(ipStr, dnsStr, cfg.mtu)
	if err != nil {
		dev.Close()
		return err
	}

	log.Printf("[TUN] Wintun WG поднят (IP=%s, MTU=%d, ifIndex=%s) — весь трафик направлен в туннель", ipStr, cfg.mtu, ifStr)

	<-ctx.Done()

	cleanupWintunRoutes(ifStr)
	dev.Close()
	log.Println("[TUN] Wintun остановлен, маршруты очищены")
	return nil
}

type wintunPacketWrapper struct {
	dev tun.Device
}

func (w *wintunPacketWrapper) ReadPacket(buf []byte) (int, error) {
	bufs := [][]byte{buf}
	sizes := []int{0}
	n, err := w.dev.Read(bufs, sizes, 0)
	if err != nil {
		return 0, err
	}
	if n == 0 {
		return 0, nil
	}
	return sizes[0], nil
}

func (w *wintunPacketWrapper) WritePacket(pkt []byte) error {
	_, err := w.dev.Write([][]byte{pkt}, 0)
	return err
}

func runWintunRAW(ctx context.Context, disp *Dispatcher, ipStr, dnsCSV string, mtu int) error {
	if mtu <= 0 {
		mtu = 1360
	}
	cleanIP := strings.Split(strings.TrimSpace(ipStr), "/")[0]
	dnsFirst := ""
	for _, part := range strings.Split(dnsCSV, ",") {
		p := strings.TrimSpace(part)
		if p != "" && !strings.Contains(p, ":") {
			dnsFirst = p
			break
		}
	}
	if dnsFirst == "" {
		dnsFirst = "1.1.1.1"
	}

	tunDev, err := tun.CreateTUN(wintunAdapterName, mtu)
	if err != nil {
		return fmt.Errorf("CreateTUN RAW (нужны права Администратора и wintun.dll): %w", err)
	}

	ifStr, err := setupWintunRoutes(cleanIP, dnsFirst, mtu)
	if err != nil {
		_ = tunDev.Close()
		return err
	}

	disp.AttachPacketTUN(&wintunPacketWrapper{dev: tunDev})
	log.Printf("[TUN] Wintun RAW поднят (IP=%s, MTU=%d, ifIndex=%s) — весь трафик направлен в туннель без WireGuard", cleanIP, mtu, ifStr)

	<-ctx.Done()

	cleanupWintunRoutes(ifStr)
	_ = tunDev.Close()
	log.Println("[TUN] Wintun RAW остановлен, маршруты очищены")
	return nil
}
