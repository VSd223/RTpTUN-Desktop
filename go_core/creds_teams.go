package main

// VK Teams TURN credentials for rtptun (vk-auth "teams"): a guest is registered in VK Teams, the guest creates its
// own call in OK Calls, and the call's turn_server is the TURN. No VK account, no call link and no captcha.
// Ported from SpaceNeuroX/proxy-turn-vk-android (go_client/creds_teams.go, GPL-3.0).
//
// Tokens, aimsid and passwords never reach logs or error texts.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	neturl "net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	fhttp "github.com/bogdanfinn/fhttp"
	tlsclient "github.com/bogdanfinn/tls-client"
	"github.com/bogdanfinn/tls-client/profiles"
	"github.com/google/uuid"
)

const (
	vkAuthModeTeams = "teams"

	teamsBaseURL = "https://u.myteam.vmailru.net/api/v149"
	teamsOKURL   = "https://calls.okcdn.ru/fb.do"
	teamsAppKey  = "CIAPPDKGDIHBABABA"
	// After "zm" comes the letter l, not the digit 1.
	teamsWimKey = "ic1zmlWFTdkiTnkL"

	teamsUserAgent = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

	teamsRateLimitLockout = time.Minute
	teamsAttempts         = 3
	// A fuse: when credentials keep being rejected, guests are not registered forever.
	teamsBudgetWindow = 10 * time.Minute
	teamsBudget       = 20
	// VK states 8 hours; a working set is reused for at most this long, so a dead TURN never sticks for 8 hours.
	teamsReuseMaxAge = 2 * time.Hour
)

// teamsPost sends one POST and returns the parsed JSON.
type teamsPost func(ctx context.Context, url, contentType, body string, headers map[string]string) (map[string]interface{}, error)

var (
	teamsMu          sync.Mutex
	teamsLockedUntil time.Time
	teamsRecent      []time.Time // registrations within teamsBudgetWindow

	teamsNewPost    = newTeamsPost
	teamsRetryDelay = time.Second
)

// fetchTeamsVkCreds is fetchVkCreds for the teams mode. It always runs under fetchVkCredsSerialized, so guests
// are registered one at a time; the per-group cache in getVkCredsCached keeps a set for teamsReuseMaxAge.
func fetchTeamsVkCreds(ctx context.Context, _ string, streamID int) (string, string, []string, error) {
	teamsMu.Lock()
	defer teamsMu.Unlock()

	if cached, ok := loadTeamsStoredCredsForStream(streamID); ok {
		log.Printf("[STREAM %d] [VK Teams] Reusing verified cached credentials (marked Pending until tunnel confirms)", streamID)
		return cached.Username, cached.Password, cloneStringSlice(cached.ServerAddrs), nil
	}

	var lastErr error
	for attempt := 1; attempt <= teamsAttempts; attempt++ {
		if err := teamsWait(ctx, attempt); err != nil {
			return "", "", nil, err
		}
		post, err := teamsNewPost()
		if err != nil {
			return "", "", nil, err
		}
		log.Printf("[STREAM %d] [VK Teams] Registering a guest and creating a call (attempt %d/%d)", streamID, attempt, teamsAttempts)
		user, pass, addrs, err := mintTeamsCredentials(ctx, post, time.Now)
		teamsRecent = append(teamsRecent, time.Now())
		if err == nil {
			log.Printf("[STREAM %d] [VK Teams] Credentials received: TURN %s", streamID, strings.Join(addrs, ", "))
			saveTeamsStoredCredsForStream(streamID, TurnCredentials{
				Username:    user,
				Password:    pass,
				ServerAddrs: cloneStringSlice(addrs),
				ExpiresAt:   time.Now().Add(teamsReuseMaxAge),
			}, true)
			return user, pass, addrs, nil
		}
		lastErr = err
		log.Printf("[STREAM %d] [VK Teams] Failed: %v", streamID, err)
		if ctx.Err() != nil {
			break
		}
		if strings.Contains(strings.ToLower(err.Error()), "rate limit") {
			teamsLockedUntil = time.Now().Add(teamsRateLimitLockout)
			break
		}
	}
	return "", "", nil, lastErr
}

// teamsWait holds the pauses before a registration and checks the limits. Called under teamsMu.
func teamsWait(ctx context.Context, attempt int) error {
	if left := time.Until(teamsLockedUntil); left > 0 {
		return fmt.Errorf("VK Teams: pause after a rate limit, %v left", left.Truncate(time.Second))
	}
	recent := teamsRecent[:0]
	for _, t := range teamsRecent {
		if time.Since(t) < teamsBudgetWindow {
			recent = append(recent, t)
		}
	}
	teamsRecent = recent
	if len(teamsRecent) >= teamsBudget {
		return fmt.Errorf("VK Teams: too many registrations (%d in %v), waiting", len(teamsRecent), teamsBudgetWindow)
	}
	if attempt <= 1 {
		return ctx.Err()
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(time.Duration(attempt-1) * teamsRetryDelay):
		return nil
	}
}

func newTeamsPost() (teamsPost, error) {
	client, err := tlsclient.NewHttpClient(tlsclient.NewNoopLogger(),
		tlsclient.WithTimeoutSeconds(20),
		tlsclient.WithClientProfile(profiles.Chrome_146),
		tlsclient.WithCookieJar(tlsclient.NewCookieJar()), tlsclient.WithDialer(newPhysicalDialer()),
	)
	if err != nil {
		return nil, fmt.Errorf("VK Teams: create tls client: %w", err)
	}
	return func(ctx context.Context, url, contentType, body string, headers map[string]string) (map[string]interface{}, error) {
		req, err := fhttp.NewRequestWithContext(ctx, "POST", url, strings.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", teamsUserAgent)
		req.Header.Set("Accept", "*/*")
		req.Header.Set("Content-Type", contentType)
		req.Header.Set("Origin", "https://myteam.mail.ru")
		req.Header.Set("Referer", "https://myteam.mail.ru/")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer resp.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		if err != nil {
			return nil, err
		}
		var out map[string]interface{}
		if err := json.Unmarshal(raw, &out); err != nil {
			return nil, fmt.Errorf("HTTP %d, the reply is not JSON", resp.StatusCode)
		}
		return out, nil
	}, nil
}

// mintTeamsCredentials walks the whole chain: guest, session, call token, anonymous OK login, a new call.
func mintTeamsCredentials(ctx context.Context, post teamsPost, now func() time.Time) (string, string, []string, error) {
	deviceID := uuid.NewString()

	call := func(step, url, contentType, body string, headers map[string]string) (map[string]interface{}, error) {
		resp, err := post(ctx, url, contentType, body, headers)
		if err != nil {
			return nil, fmt.Errorf("VK Teams %s: %w", step, err)
		}
		return resp, nil
	}
	postJSON := func(step, path string, payload interface{}, headers map[string]string) (map[string]interface{}, error) {
		body, err := json.Marshal(payload)
		if err != nil {
			return nil, fmt.Errorf("VK Teams %s: %w", step, err)
		}
		return call(step, teamsBaseURL+path, "application/json", string(body), headers)
	}
	postForm := func(step, url string, form neturl.Values) (map[string]interface{}, error) {
		return call(step, url, "application/x-www-form-urlencoded", form.Encode(), nil)
	}
	need := func(step string, resp map[string]interface{}, key string) (string, error) {
		if v, ok := teamsFind(resp, key).(string); ok && v != "" {
			return v, nil
		}
		return "", fmt.Errorf("VK Teams %s: no %s in the reply (%s)", step, key, teamsErrorSummary(resp))
	}

	// 1. Guest
	resp, err := postJSON("guest", "/rapi/auth/guest", map[string]interface{}{
		"reqId":  fmt.Sprintf("78200-%d", now().Unix()),
		"params": map[string]interface{}{"name": generateName(), "scopes": []string{"calls/probe"}},
	}, nil)
	if err != nil {
		return "", "", nil, err
	}
	guestToken, err := need("guest", resp, "token")
	if err != nil {
		return "", "", nil, err
	}
	sn, err := need("guest", resp, "sn")
	if err != nil {
		return "", "", nil, err
	}

	// 2. Session
	resp, err = postForm("startSession", teamsBaseURL+"/wim/aim/startSession", neturl.Values{
		"ts":             {strconv.FormatInt(now().Unix(), 10)},
		"a":              {guestToken},
		"userSn":         {sn},
		"k":              {teamsWimKey},
		"view":           {"online"},
		"clientName":     {"webVKTeams"},
		"language":       {"en-US"},
		"deviceId":       {deviceID},
		"sessionTimeout": {"2592000"},
		"assertCaps":     {"094613584C7F11D18222444553540000,0946135C4C7F11D18222444553540000"},
		"events":         {"myInfo,presence,webrtcMsg"},
	})
	if err != nil {
		return "", "", nil, err
	}
	aimsid, err := need("startSession", resp, "aimsid")
	if err != nil {
		return "", "", nil, err
	}

	// 3. Call platform token
	resp, err = postJSON("getAuthToken", "/rapi/okcalls/getAuthToken", map[string]interface{}{
		"reqId":  fmt.Sprintf("10711-%d", now().Unix()),
		"aimsid": aimsid,
	}, map[string]string{"X-Teams-Aimsid": aimsid})
	if err != nil {
		return "", "", nil, err
	}
	authToken, err := need("getAuthToken", resp, "token")
	if err != nil {
		return "", "", nil, err
	}

	// 4. Anonymous OK Calls login
	sessionData, err := json.Marshal(map[string]interface{}{
		"version":        3,
		"device_id":      deviceID,
		"client_version": "1.1",
		"client_type":    "SDK_JS",
		"auth_token":     authToken,
	})
	if err != nil {
		return "", "", nil, fmt.Errorf("VK Teams anonymLogin: %w", err)
	}
	resp, err = postForm("anonymLogin", teamsOKURL, neturl.Values{
		"method":          {"auth.anonymLogin"},
		"application_key": {teamsAppKey},
		"format":          {"JSON"},
		"session_data":    {string(sessionData)},
	})
	if err != nil {
		return "", "", nil, err
	}
	sessionKey, err := need("anonymLogin", resp, "session_key")
	if err != nil {
		return "", "", nil, err
	}

	// 5. The guest's own call
	resp, err = postForm("startConversation", teamsOKURL, neturl.Values{
		"method":          {"vchat.startConversation"},
		"application_key": {teamsAppKey},
		"format":          {"JSON"},
		"session_key":     {sessionKey},
		"anonymToken":     {authToken},
		"conversationId":  {uuid.NewString()},
		"isVideo":         {"false"},
		"protocolVersion": {"6"},
		"createJoinLink":  {"true"},
	})
	if err != nil {
		return "", "", nil, err
	}
	turn, ok := teamsFind(resp, "turn_server").(map[string]interface{})
	if !ok {
		return "", "", nil, fmt.Errorf("VK Teams startConversation: no turn_server in the reply (%s)", teamsErrorSummary(resp))
	}
	user, _ := turn["username"].(string)
	pass, _ := turn["credential"].(string)
	var urls []string
	if list, ok := turn["urls"].([]interface{}); ok {
		for _, item := range list {
			if s, ok := item.(string); ok {
				urls = append(urls, s)
			}
		}
	}
	addresses := turnURLsToAddresses(urls)
	if user == "" || pass == "" || len(addresses) == 0 {
		return "", "", nil, fmt.Errorf("VK Teams startConversation: incomplete turn_server")
	}
	return user, pass, addresses, nil
}

// teamsFind returns the first non-empty value of a key at any depth.
func teamsFind(node interface{}, key string) interface{} {
	switch v := node.(type) {
	case map[string]interface{}:
		if found, ok := v[key]; ok && found != nil && found != "" {
			return found
		}
		for _, child := range v {
			if found := teamsFind(child, key); found != nil {
				return found
			}
		}
	case []interface{}:
		for _, child := range v {
			if found := teamsFind(child, key); found != nil {
				return found
			}
		}
	}
	return nil
}

// teamsErrorSummary takes only error codes and texts from a reply: the rest may hold tokens.
func teamsErrorSummary(resp map[string]interface{}) string {
	var parts []string
	for _, key := range []string{"error_code", "error_msg", "code", "statusCode", "statusText", "reason"} {
		switch v := teamsFind(resp, key).(type) {
		case string:
			parts = append(parts, key+"="+truncateVKCallsLog(v, 120))
		case float64:
			parts = append(parts, key+"="+strconv.FormatInt(int64(v), 10))
		}
	}
	if len(parts) == 0 {
		return "no error code"
	}
	return strings.Join(parts, ", ")
}
