package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
)

func readBackupHost(path string) (hostProperties, float64, error) {
	const maxProfileBytes = 2 * 1024 * 1024
	var backup struct {
		Format  string
		Version int
		Host    struct {
			Focus          *string
			SettingsButton *string
			PrayerPlace    *string
			FPS            float64
		}
	}
	file, err := os.Open(path)
	if err != nil {
		return hostProperties{}, 0, fmt.Errorf("открыть профиль обоев: %w", err)
	}
	defer file.Close()
	body, err := io.ReadAll(io.LimitReader(file, maxProfileBytes+1))
	if err != nil {
		return hostProperties{}, 0, fmt.Errorf("прочитать профиль обоев: %w", err)
	}
	if len(body) > maxProfileBytes || json.Unmarshal(body, &backup) != nil ||
		backup.Format != "day-on-display-profile" || backup.Version != 1 ||
		backup.Host.Focus == nil || backup.Host.SettingsButton == nil || backup.Host.PrayerPlace == nil ||
		backup.Host.FPS <= 0 || math.IsNaN(backup.Host.FPS) || math.IsInf(backup.Host.FPS, 0) {
		return hostProperties{}, 0, errors.New("профиль обоев повреждён или имеет неподдерживаемый формат")
	}
	switch *backup.Host.SettingsButton {
	case "auto", "always", "hidden":
	default:
		return hostProperties{}, 0, errors.New("неизвестный режим кнопки настроек в профиле")
	}
	return hostProperties{*backup.Host.Focus, *backup.Host.SettingsButton, *backup.Host.PrayerPlace}, backup.Host.FPS, nil
}
