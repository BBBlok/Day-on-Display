package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	_ "embed"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"net/http"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf16"
	"unsafe"

	_ "golang.org/x/image/webp"
	"golang.org/x/sys/windows"
)

//go:embed media_helper.ps1
var mediaHelper string

const mediaCoverLimit = 384 * 1024
const mediaCoverInputLimit = 7 * 1024 * 1024

// Base64 занимает четыре байта на каждые три входных. Остальное место отводим JSON и метаданным трека.
const mediaReplyLimit = (mediaCoverInputLimit+2)/3*4 + 32*1024
const mediaCommandLineLimit = 32000

type mediaCommand struct {
	Token  string `json:"token"`
	Action string `json:"action"`
}

type mediaControls struct {
	Previous  bool `json:"previous"`
	PlayPause bool `json:"playPause"`
	Next      bool `json:"next"`
}

type mediaSnapshot struct {
	SessionID        string        `json:"sessionId"`
	Token            string        `json:"token"`
	Enabled          bool          `json:"enabled"`
	Title            string        `json:"title"`
	Artist           string        `json:"artist"`
	Album            string        `json:"album"`
	Thumbnail        string        `json:"thumbnail"`
	CoverPending     bool          `json:"coverPending"`
	State            string        `json:"state"`
	Position         float64       `json:"position"`
	Duration         float64       `json:"duration"`
	HasTimeline      bool          `json:"hasTimeline"`
	TimelineRevision uint64        `json:"timelineRevision,omitempty"`
	Rate             float64       `json:"rate,omitempty"`
	Controls         mediaControls `json:"controls"`
	positionAt       time.Time
}

type mediaReply struct {
	Snapshot *struct {
		mediaSnapshot
		Thumbnail      *string `json:"thumbnail"`
		CoverReference *bool   `json:"coverReference"`
		CoverReadMS    *int64  `json:"coverReadMs"`
		CoverReadData  bool    `json:"coverReadData"`
	} `json:"snapshot"`
	Error string `json:"error"`
}

type mediaRead struct {
	reply mediaReply
	err   error
}

// runMedia получает системную медиасессию в отдельном скрытом процессе Windows.
// Каналы процесса принадлежат хосту. EOF освобождает помощник и при аварии Go.
func runMedia(ctx context.Context, commands <-chan mediaCommand, publish func(mediaSnapshot), started func(int)) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	system, err := windows.GetSystemDirectory()
	if err != nil {
		return fmt.Errorf("каталог Windows для медиасессии: %w", err)
	}
	path := filepath.Join(system, "WindowsPowerShell", "v1.0", "powershell.exe")
	encoded := encodeMediaHelper(mediaHelper)
	if len(path)+len(encoded) > mediaCommandLineLimit {
		return errors.New("медиапомощник превысил лимит командной строки Windows")
	}

	childContext, cancel := context.WithCancel(ctx)
	defer cancel()
	cmd := exec.CommandContext(childContext, path, "-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-EncodedCommand", encoded)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	cmd.WaitDelay = 2 * time.Second
	input, err := cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("stdin медиапомощника: %w", err)
	}
	defer input.Close()
	output, err := cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("stdout медиапомощника: %w", err)
	}
	defer output.Close()
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("запустить медиапомощник: %w", err)
	}
	if started != nil {
		started(cmd.Process.Pid)
	}
	defer func() {
		input.Close()
		cancel()
		cmd.Wait()
	}()
	job, err := ownMediaProcess(uint32(cmd.Process.Pid))
	if err != nil {
		return err
	}
	defer windows.CloseHandle(job)

	responses := make(chan mediaRead, 1)
	go readMediaReplies(childContext, output, responses)
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	return exchangeMedia(ctx, input, commands, responses, ticker.C, publish)
}

func ownMediaProcess(pid uint32) (windows.Handle, error) {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0, fmt.Errorf("создать Job Object медиапомощника: %w", err)
	}
	limits := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{}
	limits.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation, uintptr(unsafe.Pointer(&limits)), uint32(unsafe.Sizeof(limits))); err != nil {
		windows.CloseHandle(job)
		return 0, fmt.Errorf("защитить жизненный цикл медиапомощника: %w", err)
	}
	process, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		windows.CloseHandle(job)
		return 0, fmt.Errorf("открыть запущенный медиапомощник: %w", err)
	}
	defer windows.CloseHandle(process)
	if err := windows.AssignProcessToJobObject(job, process); err != nil {
		windows.CloseHandle(job)
		return 0, fmt.Errorf("закрепить медиапомощник за хостом: %w", err)
	}
	return job, nil
}

func encodeMediaHelper(script string) string {
	// Windows ограничивает число символов командной строки. Сжимаем скрипт
	// в памяти, чтобы один и тот же бинарь работал с LF и CRLF в исходнике.
	var body bytes.Buffer
	zip := gzip.NewWriter(&body)
	io.WriteString(zip, script)
	zip.Close()
	loader := fmt.Sprintf(`
$payload = [IO.MemoryStream]::new([Convert]::FromBase64String('%s'))
$decoded = [IO.Compression.GZipStream]::new($payload, [IO.Compression.CompressionMode]::Decompress)
$reader = [IO.StreamReader]::new($decoded, [Text.Encoding]::UTF8)
try { $source = $reader.ReadToEnd() } finally { $reader.Dispose() }
& ([ScriptBlock]::Create($source)) %d
`, base64.StdEncoding.EncodeToString(body.Bytes()), mediaCoverInputLimit)
	chars := utf16.Encode([]rune(loader))
	encoded := make([]byte, 2*len(chars))
	for at, char := range chars {
		binary.LittleEndian.PutUint16(encoded[2*at:], char)
	}
	return base64.StdEncoding.EncodeToString(encoded)
}

func readMediaReplies(ctx context.Context, source io.Reader, results chan<- mediaRead) {
	defer close(results)
	scan := bufio.NewScanner(source)
	scan.Buffer(make([]byte, 4096), mediaReplyLimit)
	for scan.Scan() {
		var message mediaRead
		message.err = json.Unmarshal(scan.Bytes(), &message.reply)
		select {
		case results <- message:
		case <-ctx.Done():
			return
		}
		if message.err != nil {
			return
		}
	}
	if err := scan.Err(); err != nil {
		select {
		case results <- mediaRead{err: err}:
		case <-ctx.Done():
		}
	}
}

func exchangeMedia(ctx context.Context, input io.Writer, commands <-chan mediaCommand, responses <-chan mediaRead, ticks <-chan time.Time, publish func(mediaSnapshot)) error {
	encoder := json.NewEncoder(input)
	request := mediaCommand{Action: "poll"}
	var last mediaSnapshot
	var lastRawCover, decodedCover string
	for {
		if err := encoder.Encode(request); err != nil {
			return fmt.Errorf("передать запрос медиапомощнику: %w", err)
		}
		reply, err := receiveMediaReply(ctx, responses)
		if err != nil {
			return err
		}
		latest := reply.Snapshot.mediaSnapshot
		newTrack := latest.Token != "" && (latest.Token != last.Token || latest.SessionID != last.SessionID)
		latest.setTimelineAnchor(last, time.Now())
		if reply.Snapshot.Thumbnail != nil {
			if raw := *reply.Snapshot.Thumbnail; raw != lastRawCover {
				lastRawCover, decodedCover = raw, safeMediaCover(raw)
			}
			latest.Thumbnail = decodedCover
		} else if latest.SessionID == last.SessionID && latest.Token == last.Token {
			latest.Thumbnail = last.Thumbnail
		}
		if latest != last {
			last = latest
			publish(latest)
		}
		hasCoverReference := reply.Snapshot.CoverReference != nil && *reply.Snapshot.CoverReference
		fastPoll := newTrack && hasCoverReference && reply.Snapshot.CoverReadMS == nil
		if startupDiagnostics == "on" {
			if reply.Snapshot.CoverReference != nil {
				startupLog.Printf("Обложка GSMTC: новый=%t, ссылка=%t, быстрый_опрос=%t", newTrack, hasCoverReference, fastPoll)
			}
			if readMS := reply.Snapshot.CoverReadMS; readMS != nil {
				startupLog.Printf("Обложка GSMTC: чтение=%d мс, получены_данные=%t, обложка_готова=%t",
					*readMS, reply.Snapshot.CoverReadData, latest.Thumbnail != "")
			}
		}
		request = mediaCommand{Action: "poll"}
		var cmd mediaCommand
		commandsOpen := true
		if fastPoll {
			// Текст уже опубликован. Даём ожидающей команде пройти перед чтением обложки.
			select {
			case <-ctx.Done():
				return ctx.Err()
			case cmd, commandsOpen = <-commands:
			default:
			}
		} else {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case cmd, commandsOpen = <-commands:
			case <-ticks:
			}
		}
		if !commandsOpen {
			commands = nil
			if !fastPoll {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-ticks:
				}
			}
		}
		if last.allows(cmd) {
			request = cmd
		}
	}
}

func (s *mediaSnapshot) setTimelineAnchor(previous mediaSnapshot, now time.Time) {
	if s.HasTimeline && s.Token != "" && s.TimelineRevision != 0 {
		// Обложка и кнопки обновляются независимо от измерения позиции.
		if s.SessionID == previous.SessionID && s.Token == previous.Token && s.TimelineRevision == previous.TimelineRevision && !previous.positionAt.IsZero() {
			s.positionAt = previous.positionAt
		} else {
			s.positionAt = now
		}
	}
}

func (s mediaSnapshot) positionAgeMS(now time.Time) float64 {
	if !s.HasTimeline || s.State != "playing" || s.positionAt.IsZero() {
		return 0
	}
	return float64(max(0, now.Sub(s.positionAt))) / float64(time.Millisecond)
}

func receiveMediaReply(ctx context.Context, responses <-chan mediaRead) (mediaReply, error) {
	timer := time.NewTimer(8 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return mediaReply{}, ctx.Err()
	case <-timer.C:
		return mediaReply{}, errors.New("медиапомощник не ответил за 8 секунд")
	case message, ok := <-responses:
		if !ok {
			return mediaReply{}, errors.New("медиапомощник завершился до ответа")
		}
		if message.err != nil {
			return mediaReply{}, fmt.Errorf("прочитать ответ медиапомощника: %w", message.err)
		}
		if message.reply.Error != "" {
			return mediaReply{}, errors.New(message.reply.Error)
		}
		if message.reply.Snapshot == nil {
			return mediaReply{}, errors.New("ответ медиапомощника не содержит снимок")
		}
		return message.reply, nil
	}
}

func (s mediaSnapshot) allows(cmd mediaCommand) bool {
	if !s.Enabled || s.Token == "" || cmd.Token != s.Token {
		return false
	}
	switch cmd.Action {
	case "prev":
		return s.Controls.Previous
	case "playpause":
		return s.Controls.PlayPause
	case "next":
		return s.Controls.Next
	default:
		return false
	}
}

func safeMediaCover(cover string) string {
	header, content, ok := strings.Cut(cover, ";base64,")
	if !ok || len(content) > base64.StdEncoding.EncodedLen(mediaCoverInputLimit) {
		return ""
	}
	switch header {
	case "data:image/jpeg", "data:image/png", "data:image/webp", "data:image/gif":
	default:
		return ""
	}
	raw, err := base64.StdEncoding.DecodeString(content)
	if err != nil || len(raw) > mediaCoverInputLimit || http.DetectContentType(raw) != header[5:] {
		return ""
	}
	if len(raw) <= mediaCoverLimit {
		return cover
	}
	return compactMediaCover(raw)
}

func compactMediaCover(raw []byte) string {
	// Не декодируем чрезмерно большие или неподдерживаемые форматы.
	config, _, err := image.DecodeConfig(bytes.NewReader(raw))
	if err != nil || config.Width < 1 || config.Height < 1 || config.Width > 4096 || config.Height > 4096 {
		return ""
	}
	source, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return ""
	}
	const edge = 256
	scale := max(edge, config.Width, config.Height)
	width := max(1, config.Width*edge/scale)
	height := max(1, config.Height*edge/scale)
	target := image.NewRGBA(image.Rect(0, 0, width, height))
	bounds := source.Bounds()
	for y := 0; y < height; y++ {
		for x := 0; x < width; x++ {
			target.Set(x, y, source.At(bounds.Min.X+x*bounds.Dx()/width, bounds.Min.Y+y*bounds.Dy()/height))
		}
	}
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, target); err != nil || encoded.Len() > mediaCoverLimit {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(encoded.Bytes())
}
