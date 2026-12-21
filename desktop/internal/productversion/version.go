// Package productversion задаёт допустимое подмножество SemVer для выпусков Windows.
package productversion

import (
	"cmp"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

const Local = "0.0.0-local"

// Inno Setup 7.1.1 обрезает текст FileVersion после 20 символов.
// В номере только ASCII, префикс тега v в ресурс не входит.
const maxLength = 20

type Version struct {
	Version string `json:"version"`
	Channel string `json:"channel"`
	Windows string `json:"windowsVersion"`
	words   [4]uint16
}

const number = "(0|[1-9][0-9]*)"

var pattern = regexp.MustCompile(`^` + number + `\.` + number + `\.` + number + `(?:-dev\.` + number + `)?$`)

// Parse принимает версии приложения и явно помеченные комплекты стенда.
func Parse(s string) (Version, error) {
	if len(s) > maxLength {
		return Version{}, fmt.Errorf("версия длиннее %d символов", maxLength)
	}
	base, marker, marked := strings.Cut(s, "+")
	if marked && marker != "fixture" && marker != "dryrun" && marker != "vm12" {
		return Version{}, fmt.Errorf("неизвестная метка сборки %q", s)
	}
	m := pattern.FindStringSubmatch(base)
	if m == nil {
		return Version{}, fmt.Errorf("недопустимая версия %q", s)
	}
	v := Version{Version: s, Channel: "stable"}
	for i, part := range m[1:] {
		if i == 3 && part == "" {
			v.words[i] = 65535
			break
		}
		n, err := strconv.ParseUint(part, 10, 16)
		if err != nil {
			return Version{}, fmt.Errorf("компонент версии %q не помещается в WORD", part)
		}
		if i == 3 {
			if n == 0 || n == 65535 {
				return Version{}, fmt.Errorf("номер Dev должен быть от 1 до 65534")
			}
			v.Channel = "dev"
		}
		v.words[i] = uint16(n)
	}
	v.Windows = fmt.Sprintf("%d.%d.%d.%d", v.words[0], v.words[1], v.words[2], v.words[3])
	return v, nil
}

// ParseRelease исключает стенды из публичных тегов и подписанных каналов.
func ParseRelease(s string) (Version, error) {
	if strings.Contains(s, "+") {
		return Version{}, fmt.Errorf("метаданные запрещены в выпуске %q", s)
	}
	return Parse(s)
}

// Compare использует тот же числовой порядок, что и ресурсы Windows.
func Compare(a, b Version) int {
	for i, n := range a.words {
		if d := cmp.Compare(n, b.words[i]); d != 0 {
			return d
		}
	}
	return 0
}

// Follows проверяет возможность нового выпуска, а не переход пользователя.
func (v Version) Follows(prev Version) bool {
	if v.Channel == "stable" && slices.Equal(v.words[:3], prev.words[:3]) {
		return false
	}
	return Compare(v, prev) > 0
}
