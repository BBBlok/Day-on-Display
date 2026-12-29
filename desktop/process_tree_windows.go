package main

import (
	"day-on-display/desktop/internal/install"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Храним только заимствованные дескрипторы. Снимок и закрытие Job не пересекаются.
type processTree struct {
	mu    sync.Mutex
	roots []*cefProbe
}

var cefTree processTree

func (tree *processTree) add(p *cefProbe) {
	tree.mu.Lock()
	defer tree.mu.Unlock()
	tree.roots = append(tree.roots, p)
}

func (tree *processTree) remove(p *cefProbe) {
	tree.mu.Lock()
	defer tree.mu.Unlock()
	if i := slices.Index(tree.roots, p); i >= 0 {
		tree.roots = slices.Delete(tree.roots, i, i+1)
	}
}

type processRow struct {
	label    string
	pid      uintptr
	children []processRow
}

type processView struct {
	next time.Time
	text string
}

func (v *processView) refresh(hwnd uintptr, now time.Time) bool {
	if now.Before(v.next) {
		return false
	}
	v.next = now.Add(2 * time.Second)
	if visible, _, _ := isWindowVisible.Call(hwnd); visible == 0 {
		return false
	}
	if iconic, _, _ := isIconic.Call(hwnd); iconic != 0 {
		return false
	}
	current := cefTree.snapshot()
	if current == v.text {
		return false
	}
	v.text = current
	return true
}

// Только пока виден список. Ни командные строки, ни пути профилей в журнал не попадают.
func (tree *processTree) snapshot() string {
	tree.mu.Lock()
	defer tree.mu.Unlock()
	var rows []processRow
	incomplete := false
	var buffer [8194]uint64
	for _, p := range tree.roots {
		ids, err := cefJobProcesses(p.job)
		if err != nil {
			incomplete = true
			continue
		}
		if len(ids) == 0 {
			continue
		}
		row := processRow{label: roleTitle(p.role)}
		if slices.Contains(ids, uintptr(p.pid)) {
			row.pid = uintptr(p.pid)
		}
		for _, pid := range ids {
			if pid == row.pid {
				continue
			}
			label := childRole(p.job, pid, &buffer)
			row.children = append(row.children, processRow{label: label, pid: pid})
		}
		rows = append(rows, row)
	}
	return renderProcesses(os.Getpid(), rows, incomplete)
}

func roleTitle(role cefRole) string {
	switch role {
	case cefSceneRole:
		return "Wallpaper"
	case cefWindowsRole:
		return "Controls + Editor"
	case cefPanelRole:
		return "Controls"
	case cefEditorRole:
		return "Editor"
	default:
		return "CEF"
	}
}

func childRole(job windows.Handle, pid uintptr, buf *[8194]uint64) string {
	process, e := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if e != nil {
		return "CEF"
	}
	defer windows.CloseHandle(process)
	// Между снимком и OpenProcess система могла переиспользовать PID.
	ids, e := cefJobProcesses(job)
	if e != nil || !slices.Contains(ids, pid) {
		return "CEF"
	}
	var n uint32
	if windows.NtQueryInformationProcess(process, windows.ProcessCommandLineInformation, unsafe.Pointer(buf), uint32(unsafe.Sizeof(*buf)), &n) != nil {
		return "CEF"
	}
	line := (*windows.NTUnicodeString)(unsafe.Pointer(buf))
	if n < uint32(unsafe.Sizeof(*line))+uint32(line.Length) || line.Length%2 != 0 || line.Buffer == nil {
		return "CEF"
	}
	args, e := windows.DecomposeCommandLine(line.String())
	if e != nil {
		return "CEF"
	}
	return childTitle(args)
}

func childTitle(args []string) string {
	for _, arg := range args {
		switch arg {
		case "--type=gpu-process":
			return "GPU"
		case "--type=renderer":
			return "Renderer"
		case "--type=utility":
			return "Utility"
		}
	}
	return "CEF"
}

func (r processRow) count() int {
	if r.pid == 0 {
		return len(r.children)
	}
	return 1 + len(r.children)
}

func renderProcesses(host int, rows []processRow, incomplete bool) string {
	total := 1
	for _, r := range rows {
		total += r.count()
	}
	var out strings.Builder
	prefix := ""
	if incomplete {
		prefix = "≥"
	}
	fmt.Fprintf(&out, "Day on Display (%s%d)  ·  PID %d  ·  %s\r\n%s × %s%d  ·  CEF Bootstrap Application\r\n%s", prefix, total, host, install.Exe, install.CEFExe, prefix, total-1,
		windowsText("Все ветки этого экземпляра · обновление каждые 2 с", "All processes for this instance · updated every 2 seconds", "Procesos de esta instancia · se actualizan cada 2 segundos"))
	branch := func(last bool) string {
		if last {
			return "└─ "
		}
		return "├─ "
	}
	for i, r := range rows {
		last := i == len(rows)-1
		fmt.Fprintf(&out, "\r\n%s%s (%d)", branch(last), r.label, r.count())
		if r.pid != 0 {
			fmt.Fprintf(&out, "  ·  PID %d", r.pid)
		} else {
			out.WriteString("  ·  " + windowsText("завершается", "exiting", "cerrando"))
		}
		indent := "│  "
		if last {
			indent = "   "
		}
		for j, c := range r.children {
			fmt.Fprintf(&out, "\r\n%s%s%s  ·  PID %d", indent, branch(j == len(r.children)-1), c.label, c.pid)
		}
	}
	if incomplete {
		out.WriteString("\r\n" + windowsText("Часть процессов CEF недоступна.", "Some CEF processes are unavailable.", "Algunos procesos de CEF no están disponibles."))
	}
	return out.String()
}
