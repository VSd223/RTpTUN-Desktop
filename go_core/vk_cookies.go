package main

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"math/rand"
	neturl "net/url"
	"os"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	fhttp "github.com/bogdanfinn/fhttp"
	tlsclient "github.com/bogdanfinn/tls-client"
	"github.com/bogdanfinn/tls-client/profiles"
	"github.com/google/uuid"
)

const (
	vkOAuthClientID     = "6287487"
	vkOAuthAPIVersion   = "5.199"
	vkOAuthRedirectURI  = "https://oauth.vk.com/blank.html"
	vkTokenCacheTTL     = 25 * time.Minute
	vkAccountCooldown   = 10 * time.Minute
)

type vkCookieAccount struct {
	Header        string
	Map           map[string]string
	HasSession    bool
	CooldownUntil time.Time
	Failures      int
}

var (
	vkCookiesMu          sync.RWMutex
	vkCookiePool         []vkCookieAccount
	vkBoundCookiesByHash = make(map[string]string)
	vkActiveAccountIdx   int
	vkScopedCookieHeader string
	vkScopedCookieMap    map[string]string
	vkCachedAccessToken  string
	vkAccessTokenExpires time.Time
)

var allowedVkCookieHosts = map[string]bool{
	"oauth.vk.com": true,
	"login.vk.com": true,
	"login.vk.ru":  true,
	"id.vk.com":    true,
	"id.vk.ru":     true,
	"vk.com":       true,
	"vk.ru":        true,
	"m.vk.com":     true,
	"m.vk.ru":      true,
	"api.vk.com":   true,
	"api.vk.ru":    true,
	"api.vk.me":    true,
}

var allowedVkCookieNames = map[string]bool{
	"remixsid":           true,
	"remixnsid":          true,
	"remixdsid":          true,
	"remixstid":          true,
	"remixlang":          true,
	"remixlhk":           true,
	"remixb3k":           true,
	"remixsuc":           true,
	"remixmdevice":       true,
	"remixua":            true,
	"remixdt":            true,
	"remixgp":            true,
	"remixrt":            true,
	"remixsts":           true,
	"remixluas2":         true,
	"remixflash":         true,
	"remixscreen_depth":  true,
	"p":                  true,
	"l":                  true,
	"s":                  true,
	"h":                  true,
}

type rawCookieJSON struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Domain string `json:"domain"`
}

func isAllowedVkCookieHost(host string) bool {
	h := strings.ToLower(strings.TrimSpace(host))
	h = strings.TrimPrefix(h, ".")
	if h == "" {
		return false
	}
	return allowedVkCookieHosts[h]
}

func isCallRelevantCookieName(name string) bool {
	low := strings.ToLower(strings.TrimSpace(name))
	if low == "" {
		return false
	}
	if strings.HasPrefix(low, "_ym_") ||
		strings.HasPrefix(low, "_ga") ||
		strings.HasPrefix(low, "_gid") ||
		strings.HasPrefix(low, "tmr_") ||
		strings.HasPrefix(low, "_fbp") ||
		strings.HasPrefix(low, "remixad") ||
		strings.HasPrefix(low, "remix_stats") {
		return false
	}
	if allowedVkCookieNames[low] {
		return true
	}
	return strings.HasPrefix(low, "remix")
}

func parseAndFilterCallCookies(raw string) (string, map[string]string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}

	filtered := make(map[string]string)

	// Поддержка JSON-массива cookies (например, экспорт из браузера)
	if strings.HasPrefix(trimmed, "[") {
		var items []rawCookieJSON
		if err := json.Unmarshal([]byte(trimmed), &items); err == nil {
			for _, item := range items {
				name := strings.TrimSpace(item.Name)
				val := strings.TrimSpace(item.Value)
				dom := strings.TrimSpace(item.Domain)
				if name == "" || val == "" {
					continue
				}
				if dom != "" && !isAllowedVkCookieHost(dom) {
					continue
				}
				if !isCallRelevantCookieName(name) {
					continue
				}
				filtered[name] = val
			}
		}
	}

	// Поддержка стандартной строки Cookie: name1=val1; name2=val2
	if len(filtered) == 0 {
		trimmed = strings.TrimPrefix(trimmed, "Cookie:")
		trimmed = strings.TrimPrefix(trimmed, "cookie:")
		for _, part := range strings.Split(trimmed, ";") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			idx := strings.IndexByte(part, '=')
			if idx <= 0 {
				continue
			}
			name := strings.TrimSpace(part[:idx])
			val := strings.TrimSpace(part[idx+1:])
			if name == "" || val == "" {
				continue
			}
			if !isCallRelevantCookieName(name) {
				continue
			}
			filtered[name] = val
		}
	}

	if len(filtered) == 0 {
		return "", nil
	}

	keys := make([]string, 0, len(filtered))
	for k := range filtered {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		pi := 1
		if keys[i] == "remixsid" || keys[i] == "remixnsid" {
			pi = 0
		}
		pj := 1
		if keys[j] == "remixsid" || keys[j] == "remixnsid" {
			pj = 0
		}
		if pi != pj {
			return pi < pj
		}
		return keys[i] < keys[j]
	})

	pairs := make([]string, 0, len(keys))
	for _, k := range keys {
		pairs = append(pairs, k+"="+filtered[k])
	}
	return strings.Join(pairs, "; "), filtered
}

func splitCookieAccountEntries(raw string) []string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	normalized = strings.ReplaceAll(normalized, "|||", "\n")
	if strings.HasPrefix(strings.TrimSpace(normalized), "[") {
		return []string{normalized}
	}
	var entries []string
	for _, line := range strings.Split(normalized, "\n") {
		line = strings.TrimSpace(line)
		if line != "" {
			entries = append(entries, line)
		}
	}
	return entries
}

func setVkCookiesRaw(raw string) error {
	entries := splitCookieAccountEntries(raw)
	pool := make([]vkCookieAccount, 0, len(entries))
	bound := make(map[string]string)
	for _, entry := range entries {
		bindHash := ""
		cookiePart := entry
		if !strings.HasPrefix(entry, "[") && strings.Contains(entry, "::") {
			parts := strings.SplitN(entry, "::", 2)
			bindHash = strings.TrimSpace(parts[0])
			cookiePart = strings.TrimSpace(parts[1])
		}
		header, parsed := parseAndFilterCallCookies(cookiePart)
		if header == "" || len(parsed) == 0 {
			continue
		}
		if bindHash != "" {
			bound[bindHash] = header
		}
		hasSid := len(parsed["remixsid"]) >= 8 || len(parsed["remixnsid"]) >= 8
		pool = append(pool, vkCookieAccount{
			Header:     header,
			Map:        parsed,
			HasSession: hasSid,
		})
	}
	if len(pool) == 0 {
		return fmt.Errorf("не найдено подходящих cookies VK для звонков")
	}

	// Выбираем один случайный аккаунт из пула (приоритет тем, у кого есть remixsid/remixnsid)
	readyIdx := make([]int, 0, len(pool))
	for i, acc := range pool {
		if acc.HasSession {
			readyIdx = append(readyIdx, i)
		}
	}
	startIdx := 0
	if len(readyIdx) > 0 {
		startIdx = readyIdx[rand.Intn(len(readyIdx))]
	} else {
		startIdx = rand.Intn(len(pool))
	}

	vkCookiesMu.Lock()
	vkCookiePool = pool
	vkBoundCookiesByHash = bound
	vkActiveAccountIdx = startIdx
	vkScopedCookieHeader = pool[startIdx].Header
	vkScopedCookieMap = pool[startIdx].Map
	vkCachedAccessToken = ""
	vkAccessTokenExpires = time.Time{}
	vkCookiesMu.Unlock()

	log.Printf("[VK Cookies] Пул аккаунтов: %d (привязанных к хешу: %d), выбран #%d (session_ok=%t)",
		len(pool), len(bound), startIdx+1, pool[startIdx].HasSession)
	return nil
}

func getScopedVkCookieHeaderForLink(link string) string {
	link = strings.TrimSpace(link)
	vkCookiesMu.RLock()
	if h, ok := vkBoundCookiesByHash[link]; ok && h != "" {
		vkCookiesMu.RUnlock()
		return h
	}
	h := vkScopedCookieHeader
	vkCookiesMu.RUnlock()
	return h
}

// rotateVkCookieAccount переводит текущий аккаунт на cooldown (не удаляя его!)
// и переключается на следующий доступный случайный аккаунт из пула.
func rotateVkCookieAccount(reason string) bool {
	vkCookiesMu.Lock()
	defer vkCookiesMu.Unlock()

	if len(vkCookiePool) <= 1 {
		return false
	}

	now := time.Now()
	cur := vkActiveAccountIdx
	if cur >= 0 && cur < len(vkCookiePool) {
		vkCookiePool[cur].Failures++
		vkCookiePool[cur].CooldownUntil = now.Add(vkAccountCooldown)
	}

	available := make([]int, 0, len(vkCookiePool))
	for i, acc := range vkCookiePool {
		if i == cur {
			continue
		}
		if now.After(acc.CooldownUntil) || acc.CooldownUntil.IsZero() {
			available = append(available, i)
		}
	}

	nextIdx := -1
	if len(available) > 0 {
		nextIdx = available[rand.Intn(len(available))]
	} else {
		// Если все аккаунты на cooldown, берём тот, у которого cooldown истекает раньше всех (кроме текущего)
		var earliest time.Time
		for i, acc := range vkCookiePool {
			if i == cur {
				continue
			}
			if nextIdx == -1 || acc.CooldownUntil.Before(earliest) {
				nextIdx = i
				earliest = acc.CooldownUntil
			}
		}
	}

	if nextIdx < 0 || nextIdx == cur {
		return false
	}

	vkActiveAccountIdx = nextIdx
	vkScopedCookieHeader = vkCookiePool[nextIdx].Header
	vkScopedCookieMap = vkCookiePool[nextIdx].Map
	vkCachedAccessToken = ""
	vkAccessTokenExpires = time.Time{}

	log.Printf("[VK Cookies] Ротация аккаунта (%s): #%d (отложен на %v) -> #%d",
		reason, cur+1, vkAccountCooldown, nextIdx+1)
	return true
}

func loadVkCookiesFile(path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return setVkCookiesRaw(string(raw))
}

func getScopedVkCookieHeader() string {
	vkCookiesMu.RLock()
	defer vkCookiesMu.RUnlock()
	return vkScopedCookieHeader
}

func hasVkCookies() bool {
	return getScopedVkCookieHeader() != ""
}

func newVkCookiesHTTPClient() (tlsclient.HttpClient, error) {
	return tlsclient.NewHttpClient(
		tlsclient.NewNoopLogger(),
		tlsclient.WithTimeoutSeconds(20),
		tlsclient.WithClientProfile(profiles.Chrome_146),
		tlsclient.WithNotFollowRedirects(),
		tlsclient.WithDialer(newPhysicalDialer()),
	)
}

func extractAccessTokenFromURL(rawURL string) string {
	if !strings.Contains(rawURL, "access_token=") {
		return ""
	}
	part := rawURL
	if idx := strings.IndexByte(rawURL, '#'); idx >= 0 {
		part = rawURL[idx+1:]
	} else if idx := strings.IndexByte(rawURL, '?'); idx >= 0 {
		part = rawURL[idx+1:]
	}
	for _, kv := range strings.Split(part, "&") {
		if strings.HasPrefix(kv, "access_token=") {
			tok := strings.TrimPrefix(kv, "access_token=")
			if tok != "" {
				return tok
			}
		}
	}
	return ""
}

var (
	reLocationHref = regexp.MustCompile(`location\.href\s*=\s*["']([^"']+)["']`)
	reGrantAccess  = regexp.MustCompile(`(https://login\.vk\.(?:com|ru)/\?act=grant_access[^"'\s<]+)`)
	reTurnServer   = regexp.MustCompile(`"turn_server"\s*:\s*(\{[^}]*"username"[^}]*"credential"[^}]*"urls"\s*:\s*\[[^\]]*\][^}]*\})`)
)

func obtainAccessTokenFromCookies(ctx context.Context, cookieHeader string) (string, error) {
	vkCookiesMu.RLock()
	if vkCachedAccessToken != "" && time.Now().Before(vkAccessTokenExpires) {
		tok := vkCachedAccessToken
		vkCookiesMu.RUnlock()
		return tok, nil
	}
	vkCookiesMu.RUnlock()

	client, err := newVkCookiesHTTPClient()
	if err != nil {
		return "", err
	}

	authURL := fmt.Sprintf(
		"https://oauth.vk.com/authorize?client_id=%s&display=mobile&redirect_uri=%s&response_type=token&scope=messages&state=wdtt&v=%s",
		vkOAuthClientID,
		neturl.QueryEscape(vkOAuthRedirectURI),
		vkOAuthAPIVersion,
	)

	currentURL := authURL
	for hop := 0; hop < 12; hop++ {
		parsed, err := neturl.Parse(currentURL)
		if err != nil {
			return "", fmt.Errorf("oauth parse url: %w", err)
		}
		if !isAllowedVkCookieHost(parsed.Hostname()) {
			return "", fmt.Errorf("oauth redirect to non-VK host blocked: %s", parsed.Hostname())
		}

		req, err := fhttp.NewRequestWithContext(ctx, "GET", currentURL, nil)
		if err != nil {
			return "", err
		}
		req.Header.Set("User-Agent", vkCallsProfile.UserAgent)
		req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		req.Header.Set("Accept-Language", "ru-RU,ru;q=0.9,en;q=0.8")
		// Куки передаются ТОЛЬКО на разрешённые хосты авторизации/звонков VK.
		req.Header.Set("Cookie", cookieHeader)

		resp, err := client.Do(req)
		if err != nil {
			return "", err
		}
		bodyBytes, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if readErr != nil {
			return "", readErr
		}

		loc := strings.TrimSpace(resp.Header.Get("Location"))
		if tok := extractAccessTokenFromURL(loc); tok != "" {
			vkCookiesMu.Lock()
			vkCachedAccessToken = tok
			vkAccessTokenExpires = time.Now().Add(vkTokenCacheTTL)
			vkCookiesMu.Unlock()
			return tok, nil
		}
		if loc != "" {
			if strings.HasPrefix(loc, "/") {
				loc = parsed.Scheme + "://" + parsed.Host + loc
			}
			currentURL = loc
			continue
		}

		body := string(bodyBytes)
		if m := reLocationHref.FindStringSubmatch(body); len(m) > 1 {
			if tok := extractAccessTokenFromURL(m[1]); tok != "" {
				vkCookiesMu.Lock()
				vkCachedAccessToken = tok
				vkAccessTokenExpires = time.Now().Add(vkTokenCacheTTL)
				vkCookiesMu.Unlock()
				return tok, nil
			}
			currentURL = strings.ReplaceAll(m[1], "&amp;", "&")
			continue
		}
		if m := reGrantAccess.FindStringSubmatch(body); len(m) > 1 {
			currentURL = strings.ReplaceAll(m[1], "&amp;", "&")
			continue
		}
		break
	}

	return "", fmt.Errorf("не удалось получить access_token из VK cookies (проверьте свежесть remixsid)")
}

func vkAPIPostWithToken(ctx context.Context, client tlsclient.HttpClient, method string, params neturl.Values) (map[string]interface{}, error) {
	u := fmt.Sprintf("https://api.vk.ru/method/%s", method)
	req, err := fhttp.NewRequestWithContext(ctx, "POST", u, strings.NewReader(params.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", vkCallsProfile.UserAgent)
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "*/*")

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	var out map[string]interface{}
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, fmt.Errorf("vk api %s decode: %w", method, err)
	}
	return out, nil
}

func joinOKWithCallToken(ctx context.Context, client tlsclient.HttpClient, link, okToken string, streamID int) (string, string, []string, error) {
	okDeviceID := uuid.New().String()
	step4URL := "https://calls.okcdn.ru/fb.do?session_data=" +
		neturl.QueryEscape(fmt.Sprintf(`{"version":2,"device_id":"%s","client_version":"1.0.1"}`, okDeviceID)) +
		"&method=auth.anonymLogin&format=JSON&application_key=CGMMEJLGDIHBABABA"

	req4, err := fhttp.NewRequestWithContext(ctx, "POST", step4URL, nil)
	if err != nil {
		return "", "", nil, err
	}
	req4.Header.Set("User-Agent", vkCallsProfile.UserAgent)
	// Важно: на calls.okcdn.ru куки VK НЕ отправляются никогда.
	resp4Raw, err := client.Do(req4)
	if err != nil {
		return "", "", nil, err
	}
	body4, err := io.ReadAll(resp4Raw.Body)
	_ = resp4Raw.Body.Close()
	if err != nil {
		return "", "", nil, err
	}
	var resp4 map[string]interface{}
	if err := json.Unmarshal(body4, &resp4); err != nil {
		return "", "", nil, err
	}
	sessionKey, err := extractVKCallsStr(resp4, "session_key")
	if err != nil {
		return "", "", nil, fmt.Errorf("ok anonymLogin session_key: %w", err)
	}

	step5URL := fmt.Sprintf(
		"https://calls.okcdn.ru/fb.do?joinLink=%s&isVideo=false&protocolVersion=5&anonymToken=%s&method=vchat.joinConversationByLink&format=JSON&application_key=CGMMEJLGDIHBABABA&session_key=%s",
		neturl.QueryEscape(link), neturl.QueryEscape(okToken), neturl.QueryEscape(sessionKey),
	)
	req5, err := fhttp.NewRequestWithContext(ctx, "POST", step5URL, nil)
	if err != nil {
		return "", "", nil, err
	}
	req5.Header.Set("User-Agent", vkCallsProfile.UserAgent)
	resp5Raw, err := client.Do(req5)
	if err != nil {
		return "", "", nil, err
	}
	body5, err := io.ReadAll(resp5Raw.Body)
	_ = resp5Raw.Body.Close()
	if err != nil {
		return "", "", nil, err
	}
	var resp5 map[string]interface{}
	if err := json.Unmarshal(body5, &resp5); err != nil {
		return "", "", nil, err
	}
	if okErr := vkCallsOKError(resp5); okErr != nil {
		return "", "", nil, okErr
	}

	user, err := extractVKCallsStr(resp5, "turn_server", "username")
	if err != nil {
		return "", "", nil, fmt.Errorf("turn_server.username: %w", err)
	}
	pass, err := extractVKCallsStr(resp5, "turn_server", "credential")
	if err != nil {
		return "", "", nil, fmt.Errorf("turn_server.credential: %w", err)
	}
	addrs := parseVKCallsTURNAddresses(resp5)
	if len(addrs) == 0 {
		return "", "", nil, fmt.Errorf("turn_server.urls empty")
	}

	log.Printf("[STREAM %d] [VK Cookies] TURN получен через OK CDN (urls=%d)", streamID, len(addrs))
	return user, pass, addrs, nil
}

func tryJoinCallPageWithCookies(ctx context.Context, client tlsclient.HttpClient, cookieHeader, link string, streamID int) (string, string, []string, error) {
	candidates := []string{
		"https://m.vk.ru/call/join/" + link,
		"https://vk.com/call/join/" + link,
	}
	for _, pageURL := range candidates {
		req, err := fhttp.NewRequestWithContext(ctx, "GET", pageURL, nil)
		if err != nil {
			continue
		}
		req.Header.Set("User-Agent", vkCallsProfile.UserAgent)
		req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		req.Header.Set("Cookie", cookieHeader)

		resp, err := client.Do(req)
		if err != nil {
			continue
		}
		bodyBytes, readErr := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if readErr != nil {
			continue
		}
		m := reTurnServer.FindSubmatch(bodyBytes)
		if len(m) < 2 {
			continue
		}
		var ts struct {
			Username   string   `json:"username"`
			Credential string   `json:"credential"`
			URLs       []string `json:"urls"`
		}
		if err := json.Unmarshal(m[1], &ts); err != nil {
			continue
		}
		addrs := turnURLsToAddresses(ts.URLs)
		if ts.Username != "" && ts.Credential != "" && len(addrs) > 0 {
			log.Printf("[STREAM %d] [VK Cookies] TURN найден на странице звонка (urls=%d)", streamID, len(addrs))
			return ts.Username, ts.Credential, addrs, nil
		}
	}
	return "", "", nil, fmt.Errorf("turn_server не найден на странице звонка")
}

func fetchCookieVkCreds(ctx context.Context, link string, streamID int) (string, string, []string, error) {
	link = strings.TrimSpace(link)
	if u, p, urls, ok := getInjectedTurnCreds(link); ok {
		log.Printf("[STREAM %d] [VK Cookies] Используем кешированные TURN креды (urls=%d)", streamID, len(urls))
		return u, p, urls, nil
	}

	cookieHeader := getScopedVkCookieHeaderForLink(link)
	if cookieHeader == "" {
		return requestAccountTurnCreds(ctx, link, streamID)
	}

	client, err := newVkCookiesHTTPClient()
	if err != nil {
		return "", "", nil, err
	}

	// 1. Получаем access_token (только через oauth.vk.com / login.vk.com с call-only куками)
	accessToken, err := obtainAccessTokenFromCookies(ctx, cookieHeader)
	if err != nil {
		log.Printf("[STREAM %d] [VK Cookies] OAuth ошибка: %v", streamID, err)
	} else {
		// Проверяем доступность звонка
		previewParams := neturl.Values{
			"v":            {vkOAuthAPIVersion},
			"vk_join_link": {"https://vk.com/call/join/" + link},
			"fields":       {"photo_200"},
			"access_token": {accessToken},
		}
		if prevResp, prevErr := vkAPIPostWithToken(ctx, client, "calls.getCallPreview", previewParams); prevErr == nil {
			if callErr := fatalCallError(prevResp); callErr != nil {
				return "", "", nil, callErr
			}
		}

		// Пробуем получить OK call token от имени авторизованного аккаунта
		tokenMethods := []string{"calls.getCallToken", "messages.getCallToken", "calls.getAnonymousToken"}
		for _, method := range tokenMethods {
			params := neturl.Values{
				"v":            {"5.275"},
				"vk_join_link": {"https://vk.com/call/join/" + link},
				"access_token": {accessToken},
			}
			resp, apiErr := vkAPIPostWithToken(ctx, client, method, params)
			if apiErr != nil {
				continue
			}
			if callErr := fatalCallError(resp); callErr != nil {
				return "", "", nil, callErr
			}
			okTok, _ := extractVKCallsStr(resp, "response", "token")
			if okTok == "" {
				okTok, _ = extractVKCallsStr(resp, "response", "ok_token")
			}
			if okTok == "" {
				continue
			}
			u, p, addrs, joinErr := joinOKWithCallToken(ctx, client, link, okTok, streamID)
			if joinErr == nil {
				injectTurnCreds(link, u, p, addrs)
				return u, p, addrs, nil
			}
			log.Printf("[STREAM %d] [VK Cookies] %s -> OK join ошибка: %v", streamID, method, joinErr)
		}
	}

	// 2. Fallback: прямая загрузка страницы звонка с call-only cookies
	if u, p, addrs, pageErr := tryJoinCallPageWithCookies(ctx, client, cookieHeader, link, streamID); pageErr == nil {
		injectTurnCreds(link, u, p, addrs)
		return u, p, addrs, nil
	}

	// 3. Fallback: запрос через Android WebView (в него также переданы только call-only cookies)
	log.Printf("[STREAM %d] [VK Cookies] Переключаемся на WebView fallback", streamID)
	return requestAccountTurnCreds(ctx, link, streamID)
}
