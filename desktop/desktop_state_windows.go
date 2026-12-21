package main

import "errors"

var errSurfaceLost = errors.New("поверхность рабочего стола потеряна")

type hostProperties struct {
	Focus          string `json:"focus"`
	SettingsButton string `json:"settingsbutton"`
	PrayerPlace    string `json:"prayerplace"`
}

type hostState struct {
	Type   string         `json:"type"`
	User   hostProperties `json:"user"`
	FPS    float64        `json:"fps"`
	Paused bool           `json:"paused"`
}

type pauseReasons struct {
	manual, fullscreen bool
}

const (
	apiReady = iota + 1
	apiOffline
)

func desktopAPIStatus(status uint32) string {
	switch status {
	case apiReady:
		return "ready"
	case apiOffline:
		return "offline"
	default:
		return "starting"
	}
}
