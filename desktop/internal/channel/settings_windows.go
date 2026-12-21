package channel

import (
	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"errors"
)

// Установленный хост уже удерживает install.lock. Сохраняем и без настроенного источника.
func SaveAutomatic(r install.Record, enabled bool) (install.Record, error) {
	current, e := install.UpdateRecord(r.Root, r.Version)
	if e != nil {
		return r, e
	}
	if current != r {
		return r, errors.New("запись установки изменилась")
	}
	current.AutoCheck, current.AutoInstall = enabled, enabled
	if e = writeState(r.Root, "install.json", current); e != nil {
		return r, e
	}
	return current, nil
}

// Проверка данных не даёт согласия. Выбор версии выполняет только Choose.
func (v Verified) CheckPreview(r install.Record, profile install.ProfileState, store *notestore.Store) error {
	release, ok := v.Release()
	if !ok {
		return ErrIncompatible
	}
	for _, target := range release.Targets {
		if target.Architecture == r.Architecture {
			s := Selection{source: v.source, fromHash: r.PayloadHash, release: release, target: target, channel: v.Cursor().Channel}
			return s.compatible(r, false, store, profile)
		}
	}
	return ErrIncompatible
}
