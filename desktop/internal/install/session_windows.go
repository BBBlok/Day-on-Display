package install

import (
	"errors"
	"fmt"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// В WTSINFOEXW объединение выровнено на 8 байт также на x86.
// Размеры строк из WtsApi32.h включают завершающий ноль.
type wtsInfo struct {
	Level, Padding        uint32
	Session, State, Flags uint32
	Station               [33]uint16
	User                  [21]uint16
	Domain                [18]uint16
	Align                 uint32
	LogonTime             int64
}

// Начало SECURITY_LOGON_SESSION_DATA из NTSecAPI.h.
type lsaInfo struct {
	Size                  uint32
	ID                    windows.LUID
	User, Domain, Package windows.NTUnicodeString
	Kind, Session         uint32
	SID                   *windows.SID
}

type Login struct {
	SID     string
	Session uint32
	Time    int64
}

func user() (*windows.SID, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return u.User.Sid, nil
}

func currentLogin() (Login, error) {
	var empty Login
	sid, err := user()
	if err != nil {
		return empty, err
	}
	token := windows.GetCurrentProcessToken()
	var session, n uint32
	if err = windows.GetTokenInformation(token, windows.TokenSessionId, (*byte)(unsafe.Pointer(&session)), 4, &n); err != nil {
		return empty, err
	}
	var stats struct {
		TokenID, AuthenticationID windows.LUID
		Rest                      [64]byte
	}
	if err = windows.GetTokenInformation(token, windows.TokenStatistics, (*byte)(unsafe.Pointer(&stats)), uint32(unsafe.Sizeof(stats)), &n); err != nil {
		return empty, err
	}
	lsa := windows.NewLazySystemDLL("secur32.dll")
	var data *lsaInfo
	status, _, _ := lsa.NewProc("LsaGetLogonSessionData").Call(uintptr(unsafe.Pointer(&stats.AuthenticationID)), uintptr(unsafe.Pointer(&data)))
	if status != 0 || data == nil {
		return empty, fmt.Errorf("LSA не подтвердила вход, код %#x", status)
	}
	defer lsa.NewProc("LsaFreeReturnBuffer").Call(uintptr(unsafe.Pointer(data)))
	if data.Size < uint32(unsafe.Sizeof(*data)) || session == 0 || data.Session != session || data.ID != stats.AuthenticationID || data.SID == nil || !sid.Equals(data.SID) {
		return empty, errors.New("данные токена и сеанса не совпадают")
	}
	switch data.Kind {
	case 2, 10, 11, 12: // Интерактивный или удалённый вход, включая кешированные данные.
	default:
		return empty, errors.New("вход не интерактивный")
	}
	wts := windows.NewLazySystemDLL("wtsapi32.dll")
	var info *wtsInfo
	const sessionInfoEx = 25
	ok, _, err := wts.NewProc("WTSQuerySessionInformationW").Call(0, uintptr(session), sessionInfoEx, uintptr(unsafe.Pointer(&info)), uintptr(unsafe.Pointer(&n)))
	if ok == 0 {
		return empty, err
	}
	defer wts.NewProc("WTSFreeMemory").Call(uintptr(unsafe.Pointer(info)))
	if info == nil || n < uint32(unsafe.Sizeof(*info)) || info.Level != 1 || info.Session != session || info.LogonTime <= 0 {
		return empty, errors.New("WTS не подтвердила время входа")
	}
	key := Login{sid.String(), session, info.LogonTime}
	if info.State != windows.WTSActive || info.Flags != 1 || key.Time > ticks() {
		return key, errors.New("сеанс заблокирован, неактивен или время недостоверно")
	}
	return key, nil
}

func ticks() int64 { return time.Now().UnixNano()/100 + 116444736000000000 }

// Неизвестный вход не даёт разрешения на автоматическое применение.
func PreparationTime() (Login, int64) {
	l, err := currentLogin()
	if err != nil {
		l = Login{}
	}
	return l, ticks()
}

func Background(args []string) bool {
	return len(args) == 2 && args[0] == "--app" && args[1] == "--packaged"
}

// Проверку задачи вызываем только при наличии подготовленного кандидата.
// Неизвестный статус, чужая задача и произвольные параметры не дают разрешения.
func (l Login) Allows(args []string, task string, prepared Login, readyAt int64) bool {
	return l.SID != "" && l.Session != 0 && l.Time > 0 && prepared.SID == l.SID && prepared.Session != 0 &&
		prepared.Time > 0 && prepared.Time <= readyAt && readyAt < l.Time &&
		((Background(args) && task == "Enabled") || (len(args) == 0 && task == "Disabled"))
}
