package channel

import (
	"crypto/rand"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"time"

	"day-on-display/desktop/internal/install"
	"golang.org/x/sys/windows"
)

type signal struct {
	Challenge, Version, Result string
	PID, Generation            int
}

const challengeKey = "DOD_SCENE_CHALLENGE"

func TakeChallenge() string {
	value := os.Getenv(challengeKey)
	os.Unsetenv(challengeKey)
	return value
}
func Report(challenge, version, result string, generation int) {
	if challenge == "" {
		return
	}
	json.NewEncoder(os.Stdout).Encode(signal{challenge, version, result, os.Getpid(), generation})
	os.Stdout.Close()
}
func runTrial(b install.Record, args []string, lock windows.Handle, id string) string {
	dir := filepath.Join(b.Root, "app")
	cmd := exec.Command(filepath.Join(dir, install.Exe), args...)
	cmd.Dir = dir
	token := id + "." + rand.Text()
	cmd.Env = append(cmd.Environ(), challengeKey+"="+token)
	reader, writer, e := os.Pipe()
	if e != nil {
		return "failed"
	}
	defer reader.Close()
	cmd.Stdout = writer
	e = install.StartOwned(cmd, lock)
	writer.Close()
	if e != nil {
		return "failed"
	}
	reply := make(chan signal, 1)
	go func() {
		var r signal
		if json.NewDecoder(reader).Decode(&r) != nil {
			r = signal{}
		}
		reply <- r
	}()
	select {
	case r := <-reply:
		if r.Challenge == token && r.PID == cmd.Process.Pid && r.Version == b.Version {
			if r.Result == "ready" && r.Generation > 0 {
				cmd.Process.Release()
				return "ready"
			}
			if r.Result == "closed" {
				cmd.Process.Release()
				return "closed"
			}
		}
		// Ждём по исходному дескриптору. PID не используется для повторного открытия.
		exit := make(chan error, 1)
		go func() { exit <- cmd.Wait() }()
		select {
		case err := <-exit:
			if _, failed := err.(*exec.ExitError); failed {
				return "failed"
			}
		case <-time.After(10 * time.Second):
		}
	case <-time.After(3 * time.Minute):
		cmd.Process.Release()
	}
	return "unknown"
}
