package main

import (
	"context"
	"fmt"
	"log"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
)

// Операция принадлежит приложению и переживает пересоздание окна сцены.
type desktopAutostart struct {
	ctx                 context.Context
	script, installRoot string
	pending             <-chan string
}

func (auto *desktopAutostart) start(action string) {
	if auto.pending != nil {
		return
	}
	result := make(chan string, 1)
	auto.pending = result
	go func() {
		if action != "Status" {
			if _, err := auto.run(action); err != nil {
				log.Printf("[WARN] Не удалось изменить автозапуск: %v", err)
			}
		}
		log.Print("Проверяю автозапуск…")
		state, err := auto.run("Status")
		switch {
		case err != nil:
			log.Printf("[WARN] Не удалось проверить автозапуск. Нажми тумблер для повторной проверки: %v", err)
		case state == "Foreign":
			log.Print("[WARN] Задача автозапуска принадлежит другой копии или её параметры изменены.")
		case (action == "Enable" && state != "Enabled") || (action == "Remove" && state != "Disabled"):
			log.Print("[WARN] Планировщик не подтвердил изменение автозапуска.")
		case state == "Enabled":
			log.Print("Автозапуск включён.")
		case state == "Disabled":
			log.Print("Автозапуск выключен.")
		}
		result <- state
	}()
}

func (auto *desktopAutostart) run(action string) (string, error) {
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(auto.ctx, 8*time.Second)
	defer cancel()
	powershell := filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := exec.CommandContext(ctx, powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", auto.script, "-Action", action)
	if auto.installRoot != "" {
		cmd.Args = append(cmd.Args, "-InstallRoot", auto.installRoot)
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.WaitDelay = time.Second
	output, err := cmd.CombinedOutput()
	reply := strings.TrimSpace(string(output))
	if err != nil {
		return "", fmt.Errorf("%w: %s", err, reply)
	}
	if action == "Status" && reply != "Enabled" && reply != "Disabled" && reply != "Foreign" {
		return "", fmt.Errorf("неизвестный ответ Планировщика: %q", reply)
	}
	return reply, nil
}
