package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// teamsStored хранит кэшированный набор TURN-учёток VK Teams с защитой Pending:
// если прошлый запуск туннеля упал или оборвался до подтверждения работы,
// при следующем старте токен сразу считается битым и перегенерируется.
type teamsStored struct {
	Creds   TurnCredentials `json:"creds"`
	Pending bool            `json:"pending,omitempty"`
}

var (
	teamsStoreMu     sync.Mutex
	teamsCacheFile   string
	teamsStoreInited bool
)

func getTeamsCachePathForStream(streamID int) string {
	teamsStoreMu.Lock()
	defer teamsStoreMu.Unlock()
	if teamsCacheFile != "" && streamID <= 0 {
		return teamsCacheFile
	}
	dir, err := os.UserCacheDir()
	if err != nil || dir == "" {
		dir = os.TempDir()
	}
	if streamID <= 0 {
		teamsCacheFile = filepath.Join(dir, "rtptun_vk_teams_creds.json")
		return teamsCacheFile
	}
	groupIdx := streamID / 100
	if groupIdx < 1 {
		groupIdx = streamID
	}
	return filepath.Join(dir, fmt.Sprintf("rtptun_vk_teams_creds_g%d.json", groupIdx))
}

func getTeamsCachePath() string {
	return getTeamsCachePathForStream(0)
}

func loadTeamsStoredCreds() (TurnCredentials, bool) {
	return loadTeamsStoredCredsForStream(0)
}

func loadTeamsStoredCredsForStream(streamID int) (TurnCredentials, bool) {
	path := getTeamsCachePathForStream(streamID)
	teamsStoreMu.Lock()
	defer teamsStoreMu.Unlock()

	data, err := os.ReadFile(path)
	if err != nil {
		return TurnCredentials{}, false
	}
	var st teamsStored
	if err := json.Unmarshal(data, &st); err != nil {
		_ = os.Remove(path)
		return TurnCredentials{}, false
	}
	if st.Creds.Username == "" || st.Creds.Password == "" || len(st.Creds.ServerAddrs) == 0 {
		_ = os.Remove(path)
		return TurnCredentials{}, false
	}
	if time.Now().After(st.Creds.ExpiresAt) {
		_ = os.Remove(path)
		return TurnCredentials{}, false
	}
	if st.Pending {
		log.Printf("[VK Teams] Предыдущий токен остался в статусе Pending (сбой при подключении) — сбрасываю и получаю новый.")
		_ = os.Remove(path)
		return TurnCredentials{}, false
	}
	// Помечаем Pending=true до успешного подтверждения работы туннеля
	st.Pending = true
	if raw, err := json.Marshal(st); err == nil {
		_ = os.WriteFile(path, raw, 0600)
	}
	return st.Creds, true
}

func saveTeamsStoredCreds(creds TurnCredentials, pending bool) {
	saveTeamsStoredCredsForStream(0, creds, pending)
}

func saveTeamsStoredCredsForStream(streamID int, creds TurnCredentials, pending bool) {
	path := getTeamsCachePathForStream(streamID)
	teamsStoreMu.Lock()
	defer teamsStoreMu.Unlock()

	st := teamsStored{
		Creds:   creds,
		Pending: pending,
	}
	if raw, err := json.Marshal(st); err == nil {
		_ = os.WriteFile(path, raw, 0600)
	}
}

func confirmTeamsCredsWorking(username string) {
	if username == "" {
		return
	}
	path := getTeamsCachePath()
	teamsStoreMu.Lock()
	defer teamsStoreMu.Unlock()

	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var st teamsStored
	if err := json.Unmarshal(data, &st); err != nil {
		return
	}
	if st.Creds.Username == username && st.Pending {
		st.Pending = false
		if raw, err := json.Marshal(st); err == nil {
			_ = os.WriteFile(path, raw, 0600)
		}
	}
}

func invalidateTeamsStoredCreds(username string) {
	invalidateTeamsStoredCredsForStream(0, username)
}

func invalidateTeamsStoredCredsForStream(streamID int, username string) {
	path := getTeamsCachePathForStream(streamID)
	teamsStoreMu.Lock()
	defer teamsStoreMu.Unlock()

	if username == "" {
		_ = os.Remove(path)
		return
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	var st teamsStored
	if err := json.Unmarshal(data, &st); err != nil || st.Creds.Username == username {
		_ = os.Remove(path)
	}
}
