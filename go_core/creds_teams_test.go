package main

import (
	"context"
	"encoding/json"
	neturl "net/url"
	"strings"
	"testing"
	"time"
)

// fakeTeams answers like the live service and checks that each step's token reaches the next one.
func fakeTeams(t *testing.T, lastReply string) teamsPost {
	return func(_ context.Context, url, _, body string, headers map[string]string) (map[string]interface{}, error) {
		form, _ := neturl.ParseQuery(body)
		want := func(got, expected string) {
			t.Helper()
			if got != expected {
				t.Errorf("%s: got %q, want %q", url, got, expected)
			}
		}
		var reply string
		switch {
		case strings.HasSuffix(url, "/auth/guest"):
			reply = `{"status":{"code":20000},"results":{"sn":"x@guest","token":"G"}}`
		case strings.HasSuffix(url, "/startSession"):
			want(form.Get("a"), "G")
			want(form.Get("userSn"), "x@guest")
			reply = `{"response":{"statusCode":200,"data":{"aimsid":"AIM"}}}`
		case strings.HasSuffix(url, "/getAuthToken"):
			want(headers["X-Teams-Aimsid"], "AIM")
			reply = `{"results":{"token":"AUTH"}}`
		case form.Get("method") == "auth.anonymLogin":
			var data map[string]interface{}
			_ = json.Unmarshal([]byte(form.Get("session_data")), &data)
			if data["auth_token"] != "AUTH" {
				t.Errorf("auth_token = %v", data["auth_token"])
			}
			reply = `{"session_key":"SK"}`
		case form.Get("method") == "vchat.startConversation":
			want(form.Get("session_key"), "SK")
			want(form.Get("anonymToken"), "AUTH")
			reply = lastReply
		default:
			t.Fatalf("unexpected request %s", url)
		}
		var out map[string]interface{}
		if err := json.Unmarshal([]byte(reply), &out); err != nil {
			t.Fatal(err)
		}
		return out, nil
	}
}

func TestTeamsMintCredentials(t *testing.T) {
	reply := `{"turn_server":{"urls":["turn:192.0.2.1:19302","turn:192.0.2.2:19302?transport=udp"],"username":"1893528000:u","credential":"p"}}`
	user, pass, addrs, err := mintTeamsCredentials(context.Background(), fakeTeams(t, reply), time.Now)
	if err != nil {
		t.Fatal(err)
	}
	if user != "1893528000:u" || pass != "p" {
		t.Errorf("credentials = %q / %q", user, pass)
	}
	if got := strings.Join(addrs, " "); got != "192.0.2.1:19302 192.0.2.2:19302" {
		t.Errorf("addresses = %q", got)
	}
}

func TestTeamsErrorHidesTokens(t *testing.T) {
	post := fakeTeams(t, `{"error_code":4,"error_msg":"Rate limit","secret_token":"LEAK"}`)
	_, _, _, err := mintTeamsCredentials(context.Background(), post, time.Now)
	if err == nil {
		t.Fatal("expected an error")
	}
	if strings.Contains(err.Error(), "LEAK") || !strings.Contains(err.Error(), "Rate limit") {
		t.Errorf("error = %v", err)
	}
}

func TestTeamsAuthModeAccepted(t *testing.T) {
	defer setVkAuthMode("anonymous")
	if got := setVkAuthMode("teams"); got != "teams" || getVkAuthMode() != "teams" {
		t.Errorf("mode = %q", got)
	}
	if got := setVkAuthMode("cookies"); got != "cookies" || getVkAuthMode() != "cookies" {
		t.Errorf("cookies mode = %q", got)
	}
	if got := setVkAuthMode("garbage"); got != "account" {
		t.Errorf("unknown mode = %q", got)
	}
}
