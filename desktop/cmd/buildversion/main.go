// Команда buildversion разрешает только точный тег текущего коммита.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"

	"day-on-display/desktop/internal/productversion"
)

func git(args ...string) (string, error) {
	out, err := exec.Command("git", args...).Output()
	if err != nil {
		return "", fmt.Errorf("git %s: %w", args[0], err)
	}
	return strings.TrimSpace(string(out)), nil
}

func release(tag string, query func(...string) (string, error)) (productversion.Version, error) {
	raw, ok := strings.CutPrefix(tag, "v")
	if !ok {
		return productversion.Version{}, fmt.Errorf("тег должен начинаться со строчной v")
	}
	v, err := productversion.ParseRelease(raw)
	if err != nil {
		return v, err
	}
	head, err := query("rev-parse", "--verify", "HEAD")
	if err != nil {
		return v, err
	}
	commit, err := query("rev-parse", "--verify", "refs/tags/"+tag+"^{commit}")
	if err != nil || commit != head {
		return v, fmt.Errorf("тег %q не найден на HEAD", tag)
	}
	tags, err := query("tag", "--list", "v*")
	if err != nil {
		return v, err
	}
	found := false
	for _, name := range strings.Fields(tags) {
		if name == tag {
			found = true
			continue
		}
		base, _, marked := strings.Cut(strings.TrimPrefix(name, "v"), "+")
		other, err := productversion.ParseRelease(base)
		if err != nil {
			continue
		}
		// Метаданные не дают повторно занять тот же номер. Стенд не задаёт порядок выпусков.
		if marked && productversion.Compare(v, other) != 0 {
			continue
		}
		if !v.Follows(other) {
			return v, fmt.Errorf("тег %s не допускает выпуск %s", name, v.Version)
		}
	}
	if !found {
		return v, fmt.Errorf("нет точного совпадения для тега %q", tag)
	}
	return v, nil
}

func main() {
	v := productversion.Version{Version: productversion.Local, Channel: "local", Windows: "0.0.0.0"}
	var err error
	switch len(os.Args) {
	case 1:
	case 2:
		v, err = release(os.Args[1], git)
	default:
		err = fmt.Errorf("ожидался один тег выпуска")
	}
	if err == nil {
		err = json.NewEncoder(os.Stdout).Encode(v)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
