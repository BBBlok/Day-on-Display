package notestore

import (
	"bytes"
	"encoding/json"
	"errors"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unicode/utf8"
)

// В лимит входит одна цифра revision. Остальные цифры добавляет хранилище.
const MaxBytes = 2 * 1024 * 1024
const MaxWireBytes = MaxBytes + 15
const maxNotes = 499

func documentLimit(revision int64) int {
	return MaxBytes + len(strconv.FormatInt(revision, 10)) - 1
}

const maxRevision = 9007199254740991

var (
	noteID   = regexp.MustCompile("^[a-zA-Z0-9_-]{1,100}$")
	noteDate = regexp.MustCompile(`^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,3}))?)?(Z|[+-]\d\d:\d\d)?$`)
)

// JSON хранит строки в форме JSON.stringify, включая одиночные UTF-16 суррогаты.
// Это сохраняет исходное значение и точную границу размера при передаче Node ↔ Go.
type jsonValue struct {
	unsafeNumber bool
	atom         string
	array        []jsonValue
	fields       map[string]jsonValue
	keys         []string
}

type compactParser struct {
	data      []byte
	pos       int
	duplicate bool
}

func (p *compactParser) skipSpace() {
	for p.pos < len(p.data) && bytes.IndexByte([]byte(" \r\n\t"), p.data[p.pos]) >= 0 {
		p.pos++
	}
}

func (p *compactParser) value() jsonValue {
	p.skipSpace()
	start := p.pos
	switch p.data[p.pos] {
	case '"':
		return jsonValue{atom: p.quoted()}
	case '{':
		v := jsonValue{fields: make(map[string]jsonValue)}
		p.pos++
		p.skipSpace()
		for p.data[p.pos] != '}' {
			key := p.quoted()
			p.skipSpace()
			p.pos++ // Двоеточие проверено json.Valid.
			if _, exists := v.fields[key]; !exists {
				v.keys = append(v.keys, key)
			} else {
				p.duplicate = true
			}
			v.fields[key] = p.value()
			p.skipSpace()
			if p.data[p.pos] != ',' {
				break
			}
			p.pos++
			p.skipSpace()
		}
		p.pos++
		return v
	case '[':
		v := jsonValue{array: []jsonValue{}}
		p.pos++
		p.skipSpace()
		for p.data[p.pos] != ']' {
			v.array = append(v.array, p.value())
			p.skipSpace()
			if p.data[p.pos] != ',' {
				break
			}
			p.pos++
		}
		p.pos++
		return v
	}
	for p.pos < len(p.data) && bytes.IndexByte([]byte(",]} \r\n\t"), p.data[p.pos]) < 0 {
		p.pos++
	}
	atom := string(p.data[start:p.pos])
	if first := atom[0]; first == '-' || first >= '0' && first <= '9' {
		n, _ := strconv.ParseFloat(atom, 64)
		// JSON.stringify превращает бесконечность в null. До нормализации
		// запоминаем числа, которые нельзя принимать в расширениях.
		unsafe := math.IsInf(n, 0) || math.Trunc(n) == n && math.Abs(n) > maxRevision
		switch {
		case math.IsInf(n, 0):
			atom = "null"
		case n == 0:
			atom = "0"
		default:
			b, _ := json.Marshal(n)
			atom = string(b)
		}
		return jsonValue{atom: atom, unsafeNumber: unsafe}
	}
	return jsonValue{atom: atom}
}

func (p *compactParser) readHex() rune {
	value, _ := strconv.ParseUint(string(p.data[p.pos:p.pos+4]), 16, 16)
	p.pos += 4
	return rune(value)
}

func (p *compactParser) quoted() string {
	start := p.pos
	p.pos++
	for p.data[p.pos] != '"' && p.data[p.pos] != '\\' {
		p.pos++
	}
	if p.data[p.pos] == '"' {
		p.pos++
		return string(p.data[start:p.pos])
	}
	var buf strings.Builder
	buf.Write(p.data[start:p.pos])
	for p.data[p.pos] != '"' {
		ch := p.data[p.pos]
		p.pos++
		if ch != '\\' {
			buf.WriteByte(ch)
			continue
		}
		escaped := p.data[p.pos]
		p.pos++
		switch escaped {
		case '/':
			buf.WriteByte('/')
		case 'u':
			r := p.readHex()
			if r >= 0xd800 && r <= 0xdbff && bytes.HasPrefix(p.data[p.pos:], []byte("\\u")) {
				next := p.pos
				p.pos += 2
				low := p.readHex()
				if low >= 0xdc00 && low <= 0xdfff {
					r = utf16.DecodeRune(r, low)
				} else {
					p.pos = next
				}
			}
			switch r {
			case 8, 9, 10, 12, 13:
				buf.WriteByte('\\')
				buf.WriteByte("btnfr"[strings.IndexRune("\b\t\n\f\r", r)])
			case '"', '\\':
				buf.WriteByte('\\')
				buf.WriteRune(r)
			default:
				if r < 32 || utf16.IsSurrogate(r) {
					const hex = "0123456789abcdef"
					buf.WriteString("\\u")
					for _, shift := range []uint{12, 8, 4, 0} {
						buf.WriteByte(hex[(r>>shift)&15])
					}
				} else {
					buf.WriteRune(r)
				}
			}
		default:
			buf.WriteByte('\\')
			buf.WriteByte(escaped)
		}
	}
	p.pos++
	buf.WriteByte('"')
	return buf.String()
}

func (v jsonValue) appendTo(out *bytes.Buffer) {
	switch {
	case v.fields != nil:
		out.WriteByte('{')
		for i, key := range v.keys {
			if i != 0 {
				out.WriteByte(',')
			}
			out.WriteString(key)
			out.WriteByte(':')
			v.fields[key].appendTo(out)
		}
		out.WriteByte('}')
	case v.array != nil:
		out.WriteByte('[')
		for i, value := range v.array {
			if i != 0 {
				out.WriteByte(',')
			}
			value.appendTo(out)
		}
		out.WriteByte(']')
	default:
		out.WriteString(v.atom)
	}
}

func (v jsonValue) field(key string) jsonValue { return v.fields[strconv.Quote(key)] }

func (v jsonValue) string() (string, bool) {
	if !strings.HasPrefix(v.atom, "\"") {
		return "", false
	}
	var text string
	ok := json.Unmarshal([]byte(v.atom), &text) == nil
	return text, ok
}

func utf16Length(text string) int {
	count := 0
	for _, ch := range text {
		count += utf16.RuneLen(ch)
	}
	return count
}

func jsWhitespace(ch rune) bool {
	return ch >= '\t' && ch <= '\r' || ch >= 0x2000 && ch <= 0x200a ||
		strings.ContainsRune(" \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff", ch)
}

var noteKeys = []string{"\"id\"", "\"title\"", "\"body\"", "\"done\"", "\"planned\"", "\"deadline\""}
var trashNoteKeys = append(append([]string(nil), noteKeys...), `"trashed"`)

const extensionKey = `"extensions"`

func (v jsonValue) validExtension(depth int) bool {
	if depth > 24 || v.unsafeNumber {
		return false
	}
	for key, child := range v.fields {
		switch key {
		case `"__proto__"`, `"constructor"`, `"prototype"`:
			return false
		}
		if !child.validExtension(depth + 1) {
			return false
		}
	}
	for _, child := range v.array {
		if !child.validExtension(depth + 1) {
			return false
		}
	}
	return true
}

// Браузер вправе переставить ключи объекта, порядок элементов массива значим.
func (v jsonValue) equal(other jsonValue) bool {
	return v.atom == other.atom && (v.fields == nil) == (other.fields == nil) &&
		maps.EqualFunc(v.fields, other.fields, jsonValue.equal) &&
		slices.EqualFunc(v.array, other.array, jsonValue.equal)
}

type document struct {
	json       string
	revision   int64
	notes      []jsonValue
	extensions map[string]jsonValue
}

func parseDocument(raw []byte) (document, error) {
	return parseNotes(raw, false)
}

// При переходе между сборками исключаем поля v1, которые next не перенесёт.
// Обычный обмен со старым сервером сохраняет прежние правила JSON.parse.
func parseNotes(raw []byte, strict bool) (document, error) {
	if !utf8.Valid(raw) || !json.Valid(raw) {
		return document{}, ErrInvalidJSON
	}
	parser := compactParser{data: raw}
	value := parser.value()
	if strict && (parser.duplicate || len(value.keys) != 3) {
		return document{}, ErrInvalidDocument
	}
	revision, err := strconv.ParseInt(value.field("revision").atom, 10, 64)
	notes := value.field("notes").array
	// Существующие документы v1 с 500 задачами остаются читаемыми.
	if value.field("version").atom != "1" || err != nil || revision < 0 || revision > maxRevision || notes == nil || len(notes) > 500 {
		return document{}, ErrInvalidDocument
	}
	ids := make(map[string]bool, len(notes))
	var extensions map[string]jsonValue
	for _, note := range notes {
		id, _ := note.field("id").string()
		title, _ := note.field("title").string()
		body, hasBody := note.field("body").string()
		done := note.field("done").atom
		trashed, hasTrash := note.fields[`"trashed"`]
		keyCount := len(noteKeys)
		if hasTrash {
			keyCount++
		}
		if block, ok := note.fields[extensionKey]; ok {
			if parser.duplicate || block.fields == nil || !block.validExtension(0) {
				return document{}, ErrInvalidDocument
			}
			keyCount++
			if extensions == nil {
				extensions = make(map[string]jsonValue)
			}
			extensions[note.field("id").atom] = block
		}
		if strict && len(note.keys) != keyCount {
			return document{}, ErrInvalidDocument
		}
		if !noteID.MatchString(id) || ids[id] || strings.TrimFunc(title, jsWhitespace) == "" ||
			utf16Length(title) > 500 || !hasBody || utf16Length(body) > 20000 || done != "true" && done != "false" ||
			hasTrash && trashed.atom != "true" {
			return document{}, ErrInvalidDocument
		}
		ids[id] = true
		planValue, dueValue := note.field("planned"), note.field("deadline")
		planned, errPlan := parseDate(planValue)
		deadline, errDeadline := parseDate(dueValue)
		if errPlan != nil || errDeadline != nil ||
			!emptyDate(planValue) && !emptyDate(dueValue) && deadline.Before(planned) {
			return document{}, ErrInvalidDocument
		}
	}
	var out bytes.Buffer
	value.appendTo(&out)
	if out.Len() > documentLimit(revision) {
		return document{}, ErrTooLarge
	}
	return document{json: out.String(), revision: revision, notes: notes, extensions: extensions}, nil
}

func (d document) next(current document) (string, error) {
	if len(d.notes) > maxNotes {
		existing := make(map[string]bool, len(current.notes))
		for _, note := range current.notes {
			existing[note.field("id").atom] = true
		}
		for _, note := range d.notes {
			if !existing[note.field("id").atom] {
				return "", ErrInvalidDocument
			}
		}
	}
	var out bytes.Buffer
	out.WriteString("{\"version\":1,\"revision\":")
	out.WriteString(strconv.FormatInt(d.revision+1, 10))
	out.WriteString(",\"notes\":[")
	for i, note := range d.notes {
		if i != 0 {
			out.WriteByte(',')
		}
		note.keys = noteKeys
		if note.field("trashed").atom == "true" {
			note.keys = trashNoteKeys
		}
		// Редактор меняет только известные поля. Расширение остаётся у того же
		// ID до окончательного удаления, даже если редактор его не прислал.
		block, exists := current.extensions[note.field("id").atom]
		if supplied, ok := note.fields[extensionKey]; ok && (!exists || !supplied.equal(block)) {
			return "", ErrInvalidDocument
		}
		if exists {
			note.keys = append(slices.Clip(note.keys), extensionKey)
			note.fields[extensionKey] = block
		}
		note.appendTo(&out)
	}
	out.WriteString("]}")
	if out.Len() > documentLimit(d.revision+1) {
		return "", ErrTooLarge
	}
	return out.String(), nil
}

func emptyDate(value jsonValue) bool { return value.atom == "null" || value.atom == "\"\"" }

func parseDate(value jsonValue) (time.Time, error) {
	var zero time.Time
	if emptyDate(value) {
		return zero, nil
	}
	text, _ := value.string()
	match := noteDate.FindStringSubmatch(text)
	if match == nil {
		return zero, ErrInvalidDocument
	}
	number := func(index int) int { n, _ := strconv.Atoi(match[index]); return n }
	milliseconds, _ := strconv.Atoi((match[7] + "000")[:3])
	year, month, day := number(1), time.Month(number(2)), number(3)
	hour, minute, second := number(4), number(5), number(6)
	wall := time.Date(year, month, day, hour, minute, second, milliseconds*int(time.Millisecond), time.UTC)
	if wall.Year() != year || wall.Month() != month || wall.Day() != day || hour > 23 || minute > 59 || second > 59 {
		return zero, ErrInvalidDocument
	}
	switch zone := match[8]; zone {
	case "":
		return localDate(wall, time.Local), nil
	case "Z":
		return wall, nil
	default:
		h, _ := strconv.Atoi(zone[1:3])
		m, _ := strconv.Atoi(zone[4:6])
		if h > 23 || m > 59 {
			return zero, errors.New("неподдерживаемое смещение даты")
		}
		offset := time.Duration(h*60+m) * time.Minute
		if zone[0] == '-' {
			offset = -offset
		}
		return wall.Add(-offset), nil
	}
}

// JS выбирает первое такое время при переводе часов назад, а в пропуске
// переводит часы вперёд на размер скачка.
func localDate(wall time.Time, location *time.Location) time.Time {
	_, before := wall.Add(-48 * time.Hour).In(location).Zone()
	_, after := wall.Add(48 * time.Hour).In(location).Zone()
	first := wall.Add(-time.Duration(before) * time.Second)
	second := wall.Add(-time.Duration(after) * time.Second)
	if before != after {
		_, firstOffset := first.In(location).Zone()
		_, secondOffset := second.In(location).Zone()
		if secondOffset == after && (firstOffset != before || second.Before(first)) {
			return second
		}
	}
	return first
}
