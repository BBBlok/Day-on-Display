package channel

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"

	"day-on-display/desktop/internal/install"
	"day-on-display/desktop/internal/notestore"
	"day-on-display/desktop/internal/productversion"
)

// Consent хранится до завершения конкретной смены канала. Создаётся интерфейсом
// только после явного подтверждения. Отмена или новый выбор сбрасывают его.
type Consent struct {
	InstallationID, Architecture, Version, Channel, PayloadSHA256 string
	Destination                                                   Cursor
}

type Selection struct {
	source   Verifier
	fromHash string
	release  Release
	target   Target
	channel  string
}

func (s Selection) Target() Target { return s.target }

// VerifyInstalled проверяет подтверждённую версию по сохранённой подписанной
// паре. Это доказательство состава для восстановления и удаления, не выбор
// обновления. Запускатель мог остаться от предыдущего выпуска.
func (v Verified) VerifyInstalled(current install.Record, confirmed Cursor, manifest, dir string) error {
	if e := v.identify(current, confirmed); e != nil {
		return e
	}
	release, _ := v.Release()
	return current.VerifyPayload(manifest, dir, release.CEF)
}
func (v Verified) identify(current install.Record, confirmed Cursor) error {
	r, ok := v.Release()
	if !ok || confirmed != v.cursor || current.Version != r.Version || current.Channel != v.index.Channel ||
		current.Schema != r.InstallSchema || current.Protocol != r.Protocol {
		return errors.New("установка не соответствует подтверждённому выпуску")
	}
	for _, target := range r.Targets {
		if current.Architecture == target.Architecture && current.PayloadHash == target.PayloadSHA256 && current.LauncherHash == target.LauncherSHA256 && current.LauncherBytes == target.LauncherBytes {
			return nil
		}
	}
	return errors.New("не подтверждена опись установленной архитектуры")
}

// Select вызывается с проверенной записью установки и последней принятой
// ревизией запрошенного канала. Не разрешает применение к живому профилю.
func (v Verified) Select(current install.Record, latest Cursor, approval *Consent) (Selection, error) {
	r, ok := v.Release()
	if !ok || latest != v.cursor {
		return Selection{}, errors.New("нет актуального выпуска")
	}
	from, err := v.source.parseVersion(current.Version)
	if err != nil || current.Channel != from.Channel || current.ID == "" || !validHash(current.PayloadHash) || current.Schema != r.InstallSchema || !current.Protocol.Supported() {
		return Selection{}, errors.New("установка не подтверждена")
	}
	to, err := v.source.parseVersion(r.Version)
	if err != nil {
		return Selection{}, err
	}
	if current.Channel == v.index.Channel {
		if approval != nil || productversion.Compare(to, from) <= 0 {
			return Selection{}, errors.New("нет более новой версии своего канала")
		}
	} else {
		expected := Consent{current.ID, current.Architecture, current.Version, current.Channel, current.PayloadHash, v.cursor}
		if approval == nil || *approval != expected {
			return Selection{}, errors.New("не подтверждена смена канала на этот выпуск")
		}
	}
	for _, t := range r.Targets {
		if t.Architecture == current.Architecture {
			return Selection{source: v.source, fromHash: current.PayloadHash, release: r, target: t, channel: v.index.Channel}, nil
		}
	}
	return Selection{}, errors.New("нет установленной архитектуры")
}

// Начиная с dev.3 каждый выпуск с этой схемой обязан читать полный список
// при любой допустимой ревизии. В dev.1 и dev.2 счётчик входил в лимит.
func revisionRoom(version string) bool {
	first, _ := productversion.ParseRelease("0.0.1-dev.3")
	v, err := productversion.Parse(version)
	return err == nil && productversion.Compare(v, first) >= 0
}

func (s Selection) reader() install.DataContract {
	r := s.release
	return install.DataContract{PreservesExtensions: r.PreservesExtensions, RevisionRoom: revisionRoom(r.Version),
		DataSchema: r.DataSchema, CEF: r.CEF, InstallSchema: r.InstallSchema, Protocol: r.Protocol}
}

// CheckTransition требуется повторно перед применением. Хеш фактической
// описи проверяется независимо от разрешения на выбор выпуска.
func (s Selection) CheckTransition(from install.DataContract, actual [32]byte, profile install.ProfileState, tasks *notestore.Store) error {
	if hex.EncodeToString(from.PayloadHash[:]) != s.fromHash {
		return errors.New("после выбора изменилась установленная версия")
	}
	digest, err := hex.DecodeString(s.target.PayloadSHA256)
	if err != nil || len(digest) != 32 {
		return errors.New("нет описи цели")
	}
	to := s.reader()
	to.PayloadHash = actual
	return install.CheckDataTransition(from, to, [32]byte(digest), profile, tasks)
}

// VerifyPayload работает и с установленными файлами. Запускатель A остаётся
// под собственной проверкой до отдельной операции его замены.
func (s Selection) VerifyPayload(manifest, dir string) error {
	r := install.Record{Protocol: s.release.Protocol, Version: s.release.Version, Channel: s.channel, Architecture: s.target.Architecture, PayloadHash: s.target.PayloadSHA256, LauncherHash: s.target.LauncherSHA256, LauncherBytes: s.target.LauncherBytes}
	return r.VerifyPayload(manifest, dir, s.release.CEF)
}

func verifyFile(src io.Reader, dst io.Writer, size int64, sum string) error {
	if size <= 0 || size > MaxSetup || !validHash(sum) {
		return errors.New("нет подтверждённых параметров файла")
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(dst, h), io.LimitReader(src, size+1))
	if err != nil {
		return err
	}
	if n != size || hex.EncodeToString(h.Sum(nil)) != sum {
		return errors.New("размер или SHA-256 не совпадает")
	}
	return nil
}

func (s Selection) VerifyLauncher(file io.Reader) error {
	return verifyFile(file, io.Discard, s.target.LauncherBytes, s.target.LauncherSHA256)
}
func (s Selection) VerifySetup(file io.Reader) error {
	return verifyFile(file, io.Discard, s.target.SetupBytes, s.target.SetupSHA256)
}
