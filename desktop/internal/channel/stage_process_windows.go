package channel

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Дескрипторы родителей запрещают переименование до окончания распаковки.
type pins []windows.Handle

func (p *pins) close() {
	for _, h := range *p {
		windows.CloseHandle(h)
	}
	*p = nil
}
func (p *pins) directory(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || len(filepath.VolumeName(path)) != 2 || strings.Contains(path[2:], ":") {
		return errors.New("неверный путь подготовки")
	}
	dir := path[:3]
	if windows.GetDriveType(windows.StringToUTF16Ptr(dir)) != windows.DRIVE_FIXED {
		return errors.New("требуется локальный том")
	}
	for _, part := range strings.Split(path[3:], "\\") {
		if !filepath.IsLocal(part) || strings.TrimRight(part, " .") != part {
			return errors.New("неверное имя каталога")
		}
		dir = filepath.Join(dir, part)
		h, err := openPinned(dir, true)
		if err != nil {
			return err
		}
		*p = append(*p, h)
	}
	return nil
}
func openPinned(path string, dir bool) (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, err
	}
	access, share, flags := uint32(windows.GENERIC_READ), uint32(windows.FILE_SHARE_READ), uint32(windows.FILE_FLAG_OPEN_REPARSE_POINT)
	if dir {
		access = windows.FILE_READ_ATTRIBUTES
		share |= windows.FILE_SHARE_WRITE
		flags |= windows.FILE_FLAG_BACKUP_SEMANTICS
	}
	h, err := windows.CreateFile(name, access, share, nil, windows.OPEN_EXISTING, flags, 0)
	if err != nil {
		return 0, err
	}
	var info windows.ByHandleFileInformation
	err = windows.GetFileInformationByHandle(h, &info)
	if err != nil || info.FileAttributes&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (info.FileAttributes&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != dir || (!dir && info.NumberOfLinks != 1) {
		windows.CloseHandle(h)
		return 0, errors.New("перенаправление или чужой тип файла подготовки")
	}
	return h, nil
}
func pinnedFile(path string) (*os.File, error) {
	h, err := openPinned(path, false)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}

// При аварийном выходе Setup.tmp не удаляет свои файлы. Изолируем TEMP и TMP
// в окружении дочернего процесса, не меняя окружение работающего хоста.
func stageEnvironment(dir string) []uint16 {
	var block []uint16
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		if strings.EqualFold(key, "TEMP") || strings.EqualFold(key, "TMP") {
			entry = key + "=" + dir
		}
		block = append(block, windows.StringToUTF16(entry)...)
	}
	return append(block, 0)
}

// Inno запускает дочерний Setup.tmp. Оба процесса входят в задание с момента
// создания, иначе при отмене дочерний процесс мог бы продолжить запись.
func runStage(ctx context.Context, exe, root, dir, id string) error {
	tmp := filepath.Join(os.TempDir(), "dod-"+id)
	if err := os.Mkdir(tmp, 0700); err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	var locked pins
	defer locked.close()
	if err := locked.directory(tmp); err != nil {
		return err
	}
	env := stageEnvironment(tmp)
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(job)
	var limits windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err = windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		return err
	}
	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return err
	}
	defer attrs.Delete()
	const jobList = 0x0002000D
	if err = attrs.Update(jobList, unsafe.Pointer(&job), unsafe.Sizeof(job)); err != nil {
		return err
	}
	startup := windows.StartupInfoEx{StartupInfo: windows.StartupInfo{Cb: uint32(unsafe.Sizeof(windows.StartupInfoEx{})), Flags: windows.STARTF_USESHOWWINDOW, ShowWindow: windows.SW_HIDE}, ProcThreadAttributeList: attrs.List()}
	args := []string{exe, "/STAGE=1", "/STAGEROOT=" + root, "/OPERATION=" + id, "/DIR=" + filepath.Join(dir, "files"), "/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/NOCLOSEAPPLICATIONS", "/NORESTARTAPPLICATIONS", "/LOG=" + filepath.Join(dir, "setup.log")}
	var proc windows.ProcessInformation
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = windows.CreateProcess(windows.StringToUTF16Ptr(exe), windows.StringToUTF16Ptr(windows.ComposeCommandLine(args)), nil, nil, false, windows.EXTENDED_STARTUPINFO_PRESENT|windows.CREATE_NO_WINDOW|windows.CREATE_UNICODE_ENVIRONMENT, &env[0], windows.StringToUTF16Ptr(dir), &startup.StartupInfo, &proc); err != nil {
		return err
	}
	windows.CloseHandle(proc.Thread)
	defer windows.CloseHandle(proc.Process)
	for {
		if err = ctx.Err(); err != nil {
			if e := windows.TerminateJobObject(job, 1); e != nil {
				return e
			}
			windows.WaitForSingleObject(job, 5000)
			return err
		}
		result, e := windows.WaitForSingleObject(proc.Process, 150)
		if e != nil {
			return e
		}
		if result == windows.WAIT_OBJECT_0 {
			break
		}
	}
	var code uint32
	if err = windows.GetExitCodeProcess(proc.Process, &code); err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("подготовка Setup завершилась с кодом %d", code)
	}
	return ctx.Err()
}
