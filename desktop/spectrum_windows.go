package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"log"
	"math"
	"math/bits"
	"math/cmplx"
	"runtime"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const spectrumBands = 64

var (
	spectrumCreateCOM       = windows.NewLazySystemDLL("ole32.dll").NewProc("CoCreateInstance")
	spectrumEnumeratorClass = windows.GUID{Data1: 0xbcde0395, Data2: 0xe52f, Data3: 0x467c, Data4: [8]byte{0x8e, 0x3d, 0xc4, 0x57, 0x92, 0x91, 0x69, 0x2e}}
	spectrumEnumeratorIID   = windows.GUID{Data1: 0xa95664d2, Data2: 0x9614, Data3: 0x4f35, Data4: [8]byte{0xa7, 0x46, 0xde, 0x8d, 0xb6, 0x36, 0x17, 0xe6}}
	spectrumAudioClientIID  = windows.GUID{Data1: 0x1cb9ad4c, Data2: 0xdbfa, Data3: 0x4c32, Data4: [8]byte{0xb1, 0x78, 0xc2, 0xf5, 0x68, 0xa7, 0x03, 0xb2}}
	spectrumCaptureIID      = windows.GUID{Data1: 0xc8adbd64, Data2: 0xe71e, Data3: 0x48a0, Data4: [8]byte{0xa4, 0xde, 0x18, 0x5c, 0x39, 0x5c, 0xd3, 0x17}}
)

// WASAPI использует базовые COM-интерфейсы из mmdeviceapi.h и audioclient.h.
type spectrumCOM struct{ methods *[15]uintptr }

func spectrumResult(hr uintptr, operation string) error {
	if int32(hr) < 0 {
		return fmt.Errorf("%s: HRESULT 0x%08X", operation, uint32(hr))
	}
	return nil
}

func (object *spectrumCOM) release() {
	syscall.SyscallN(object.methods[2], uintptr(unsafe.Pointer(object)))
}

// runSpectrum читает общий выходной микс, включая собственный звук DoD.
// nil означает недоступный поток, 128 нулей означают тишину доступного выхода.
// Публикуемый снимок принадлежит получателю, callback не должен блокироваться.
func runSpectrum(ctx context.Context, publish func([]float64)) error {
	if ctx.Err() != nil {
		return nil
	}
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if err := windows.CoInitializeEx(0, windows.COINIT_MULTITHREADED); err != nil && !errors.Is(err, syscall.Errno(windows.S_FALSE)) {
		return fmt.Errorf("инициализация WASAPI COM: %w", err)
	}
	defer windows.CoUninitialize()
	var enumerator *spectrumCOM
	hr, _, _ := spectrumCreateCOM.Call(uintptr(unsafe.Pointer(&spectrumEnumeratorClass)), 0, windows.CLSCTX_INPROC_SERVER,
		uintptr(unsafe.Pointer(&spectrumEnumeratorIID)), uintptr(unsafe.Pointer(&enumerator)))
	if err := spectrumResult(hr, "создать MMDeviceEnumerator"); err != nil {
		return err
	}
	defer enumerator.release()

	var capture *spectrumCapture
	var lastError string
	report := func(err error) {
		if err == nil {
			lastError = ""
		} else if message := err.Error(); message != lastError {
			log.Printf("Спектр WASAPI: %s", message)
			lastError = message
		}
	}
	disconnect := func() {
		if capture != nil {
			capture.close()
			capture = nil
			publish(nil)
		}
	}
	defer func() {
		if capture != nil {
			capture.close()
		}
	}()
	openDefault := func() {
		endpoint, id, err := spectrumDefaultEndpoint(enumerator)
		if err != nil {
			disconnect()
			report(err)
			return
		}
		defer endpoint.release()
		if capture != nil && capture.deviceID == id {
			return
		}
		disconnect()
		capture, err = openSpectrumCapture(endpoint, id)
		report(err)
	}

	publish(nil)
	openDefault()
	devices := time.NewTicker(time.Second)
	defer devices.Stop()
	packets := time.NewTicker(time.Second / 30)
	defer packets.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-devices.C:
			openDefault()
		case now := <-packets.C:
			if capture == nil {
				continue
			}
			if err := capture.drain(now); err != nil {
				disconnect()
				report(err)
				continue
			}
			if now.Sub(capture.lastSamples) >= 100*time.Millisecond {
				// Когда никакое приложение не играет, loopback может не
				// прислать пакет вообще. Сам endpoint при этом доступен.
				capture.fft.clear()
			}
			publish(capture.fft.snapshot())
		}
	}
}

func spectrumDefaultEndpoint(enumerator *spectrumCOM) (*spectrumCOM, string, error) {
	var endpoint *spectrumCOM
	// IMMDeviceEnumerator.GetDefaultAudioEndpoint(eRender, eMultimedia).
	hr, _, _ := syscall.SyscallN(enumerator.methods[4], uintptr(unsafe.Pointer(enumerator)), 0, 1, uintptr(unsafe.Pointer(&endpoint)))
	if err := spectrumResult(hr, "получить устройство вывода по умолчанию"); err != nil {
		return nil, "", err
	}
	var id *uint16
	hr, _, _ = syscall.SyscallN(endpoint.methods[5], uintptr(unsafe.Pointer(endpoint)), uintptr(unsafe.Pointer(&id))) // IMMDevice.GetId
	if err := spectrumResult(hr, "прочитать идентификатор устройства вывода"); err != nil {
		endpoint.release()
		return nil, "", err
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(id))
	return endpoint, windows.UTF16PtrToString(id), nil
}

type spectrumCapture struct {
	deviceID    string
	client      *spectrumCOM
	packets     *spectrumCOM
	format      spectrumFormat
	bufferSize  uint32
	fft         *spectrumFFT
	lastSamples time.Time
}

func openSpectrumCapture(endpoint *spectrumCOM, id string) (*spectrumCapture, error) {
	var client *spectrumCOM
	// IMMDevice.Activate(IID_IAudioClient).
	hr, _, _ := syscall.SyscallN(endpoint.methods[3], uintptr(unsafe.Pointer(endpoint)), uintptr(unsafe.Pointer(&spectrumAudioClientIID)),
		windows.CLSCTX_INPROC_SERVER, 0, uintptr(unsafe.Pointer(&client)))
	if err := spectrumResult(hr, "открыть IAudioClient"); err != nil {
		return nil, err
	}
	ready := false
	defer func() {
		if !ready {
			client.release()
		}
	}()
	var mix *byte
	hr, _, _ = syscall.SyscallN(client.methods[8], uintptr(unsafe.Pointer(client)), uintptr(unsafe.Pointer(&mix))) // GetMixFormat
	if err := spectrumResult(hr, "прочитать формат общего аудиопотока"); err != nil {
		return nil, err
	}
	defer windows.CoTaskMemFree(unsafe.Pointer(mix))
	raw := unsafe.Slice(mix, 18)
	if binary.LittleEndian.Uint16(raw) == 0xfffe && binary.LittleEndian.Uint16(raw[16:]) >= 22 {
		raw = unsafe.Slice(mix, 40) // WAVEFORMATEXTENSIBLE.
	}
	format, err := parseSpectrumFormat(raw)
	if err != nil {
		return nil, err
	}
	// IAudioClient.Initialize: shared loopback, 100 мс буфера, период
	// выбирает движок. Захват опрашивается раз в 33 мс.
	const shared, loopback, bufferDuration = 0, 0x00020000, 1_000_000
	if unsafe.Sizeof(uintptr(0)) == 4 {
		hr, _, _ = syscall.SyscallN(client.methods[3], uintptr(unsafe.Pointer(client)), shared, loopback, bufferDuration, 0, 0, 0, uintptr(unsafe.Pointer(mix)), 0)
	} else {
		hr, _, _ = syscall.SyscallN(client.methods[3], uintptr(unsafe.Pointer(client)), shared, loopback, bufferDuration, 0, uintptr(unsafe.Pointer(mix)), 0)
	}
	if err := spectrumResult(hr, "инициализировать WASAPI loopback"); err != nil {
		return nil, err
	}
	var bufferSize uint32
	hr, _, _ = syscall.SyscallN(client.methods[4], uintptr(unsafe.Pointer(client)), uintptr(unsafe.Pointer(&bufferSize))) // GetBufferSize
	if err := spectrumResult(hr, "прочитать размер буфера WASAPI"); err != nil {
		return nil, err
	}
	if bufferSize == 0 || bufferSize > uint32(format.rate*2) {
		return nil, fmt.Errorf("неожиданный размер буфера WASAPI: %d кадров", bufferSize)
	}
	var packets *spectrumCOM
	hr, _, _ = syscall.SyscallN(client.methods[14], uintptr(unsafe.Pointer(client)), uintptr(unsafe.Pointer(&spectrumCaptureIID)), uintptr(unsafe.Pointer(&packets))) // GetService
	if err := spectrumResult(hr, "получить IAudioCaptureClient"); err != nil {
		return nil, err
	}
	hr, _, _ = syscall.SyscallN(client.methods[10], uintptr(unsafe.Pointer(client))) // Start
	if err := spectrumResult(hr, "начать WASAPI loopback"); err != nil {
		packets.release()
		return nil, err
	}
	ready = true
	return &spectrumCapture{deviceID: id, client: client, packets: packets, format: format, bufferSize: bufferSize, fft: newSpectrumFFT(format.rate)}, nil
}

func (capture *spectrumCapture) close() {
	syscall.SyscallN(capture.client.methods[11], uintptr(unsafe.Pointer(capture.client))) // Stop
	capture.packets.release()
	capture.client.release()
}

func (capture *spectrumCapture) drain(now time.Time) error {
	client := capture.packets
	for range 32 {
		var next uint32
		hr, _, _ := syscall.SyscallN(client.methods[5], uintptr(unsafe.Pointer(client)), uintptr(unsafe.Pointer(&next))) // GetNextPacketSize
		if err := spectrumResult(hr, "прочитать размер следующего аудиопакета"); err != nil || next == 0 {
			return err
		}
		var data *byte
		var count, flags uint32
		hr, _, _ = syscall.SyscallN(client.methods[3], uintptr(unsafe.Pointer(client)), uintptr(unsafe.Pointer(&data)),
			uintptr(unsafe.Pointer(&count)), uintptr(unsafe.Pointer(&flags)), 0, 0) // GetBuffer
		if err := spectrumResult(hr, "получить аудиопакет"); err != nil {
			return err
		}
		if count == 0 {
			return nil
		}
		const discontinuity, silent = 1, 2
		invalid := count > capture.bufferSize || flags&silent == 0 && data == nil
		if !invalid {
			if flags&discontinuity != 0 {
				capture.fft.clear()
			}
			if flags&silent != 0 {
				capture.fft.addSilence(int(count))
			} else {
				raw := unsafe.Slice(data, int(count)*capture.format.block)
				capture.fft.addPCM(capture.format, raw)
			}
			capture.lastSamples = now
		}
		hr, _, _ = syscall.SyscallN(client.methods[4], uintptr(unsafe.Pointer(client)), uintptr(count)) // ReleaseBuffer
		if err := spectrumResult(hr, "освободить аудиопакет"); err != nil {
			return err
		}
		if invalid {
			return errors.New("WASAPI вернул пакет за пределами буфера")
		}
	}
	return nil
}

type spectrumFormat struct {
	rate, block, bytes int
	floating           bool
	weights            [][2]float64
}

func parseSpectrumFormat(raw []byte) (spectrumFormat, error) {
	var format spectrumFormat
	if len(raw) < 18 {
		return format, errors.New("неполный WAVEFORMATEX")
	}
	tag := binary.LittleEndian.Uint16(raw)
	channels := int(binary.LittleEndian.Uint16(raw[2:]))
	format.rate = int(binary.LittleEndian.Uint32(raw[4:]))
	format.block = int(binary.LittleEndian.Uint16(raw[12:]))
	width := int(binary.LittleEndian.Uint16(raw[14:]))
	format.bytes = width / 8
	var mask uint32
	if tag == 0xfffe {
		// PCM и IEEE_FLOAT имеют GUID вида XXXXXXXX-0000-0010-8000-00aa00389b71.
		tail := []byte{0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71}
		if len(raw) < 40 || binary.LittleEndian.Uint16(raw[16:]) < 22 ||
			binary.LittleEndian.Uint16(raw[26:]) != 0 || string(raw[28:40]) != string(tail) {
			return format, errors.New("неподдерживаемый подтип WAVEFORMATEXTENSIBLE")
		}
		tag = binary.LittleEndian.Uint16(raw[24:])
		mask = binary.LittleEndian.Uint32(raw[20:])
	}
	format.floating = tag == 3 && width == 32
	integer := tag == 1 && (width == 8 || width == 16 || width == 24 || width == 32)
	if channels < 1 || channels > 32 || format.rate < 8000 || format.rate > 384000 ||
		format.block != format.bytes*channels || !format.floating && !integer {
		return format, fmt.Errorf("неподдерживаемый формат WASAPI: tag=%d, каналы=%d, частота=%d, бит=%d, кадр=%d", tag, channels, format.rate, width, format.block)
	}
	format.weights = make([][2]float64, channels)
	if channels == 1 {
		format.weights[0] = [2]float64{1, 1}
		return format, nil
	}
	if bits.OnesCount32(mask) != channels {
		format.weights[0], format.weights[1] = [2]float64{1, 0}, [2]float64{0, 1}
		for channel := 2; channel < channels; channel++ {
			format.weights[channel] = [2]float64{.5, .5}
		}
		return format, nil
	}
	for channel := range format.weights {
		speaker := bits.TrailingZeros32(mask) // Каналы идут по возрастанию битов dwChannelMask.
		mask &= mask - 1
		switch speaker {
		case 0:
			format.weights[channel] = [2]float64{1, 0} // FRONT_LEFT
		case 1:
			format.weights[channel] = [2]float64{0, 1} // FRONT_RIGHT
		case 4, 6, 9, 12, 15:
			format.weights[channel] = [2]float64{.707, 0}
		case 5, 7, 10, 14, 17:
			format.weights[channel] = [2]float64{0, .707}
		default:
			format.weights[channel] = [2]float64{.5, .5} // Центральные каналы и LFE.
		}
	}
	return format, nil
}

func (format spectrumFormat) sample(raw []byte) float64 {
	switch format.bytes {
	case 1:
		return float64(int(raw[0])-128) / 128
	case 2:
		return float64(int16(binary.LittleEndian.Uint16(raw))) / (1 << 15)
	case 3:
		return float64(int32(uint32(raw[0])<<8|uint32(raw[1])<<16|uint32(raw[2])<<24)) / (1 << 31)
	default:
		value := binary.LittleEndian.Uint32(raw)
		if !format.floating {
			return float64(int32(value)) / (1 << 31)
		}
		sample := float64(math.Float32frombits(value))
		if math.IsNaN(sample) || math.IsInf(sample, 0) {
			return 0
		}
		return math.Max(-1, math.Min(1, sample))
	}
}

type spectrumFFT struct {
	left, right, window []float64
	work, twiddle       []complex128
	position            int
	nonzero             int
	scale               float64
	bands               [spectrumBands][2]int
}

func newSpectrumFFT(rate int) *spectrumFFT {
	// Окно порядка 43–85 мс даёт шаг частоты не крупнее 24 Гц.
	size := 1 << bits.Len(uint((rate+23)/24-1))
	fft := &spectrumFFT{
		left: make([]float64, size), right: make([]float64, size), window: make([]float64, size),
		work: make([]complex128, size), twiddle: make([]complex128, size/2),
	}
	var windowSum float64
	for index := range fft.window {
		fft.window[index] = .5 - .5*math.Cos(2*math.Pi*float64(index)/float64(size-1))
		windowSum += fft.window[index]
	}
	fft.scale = 2 / windowSum
	for index := range fft.twiddle {
		fft.twiddle[index] = cmplx.Rect(1, -2*math.Pi*float64(index)/float64(size))
	}
	// У WE нет опубликованных границ корзин. Подбираем их по четырём
	// группам анализатора DoD: нижние десять отсчётов отвечают за бас.
	anchors := [...]struct {
		band int
		hz   float64
	}{{0, 18}, {4, 110}, {10, 300}, {22, 1500}, {48, 8000}, {64, 20000}}
	hzPerBin := float64(rate) / float64(size)
	for segment := 1; segment < len(anchors); segment++ {
		start, end := anchors[segment-1], anchors[segment]
		step := math.Pow(end.hz/start.hz, 1/float64(end.band-start.band))
		lower := start.hz
		for band := start.band; band < end.band; band++ {
			upper := lower * step
			first := max(1, int(math.Ceil(lower/hzPerBin)))
			last := max(first+1, int(math.Ceil(upper/hzPerBin)))
			fft.bands[band] = [2]int{first, min(size/2+1, last)}
			lower = upper
		}
	}
	return fft
}

func (fft *spectrumFFT) clear() {
	if fft.nonzero != 0 {
		clear(fft.left)
		clear(fft.right)
	}
	fft.position, fft.nonzero = 0, 0
}

func (fft *spectrumFFT) addSilence(frames int) {
	if frames >= len(fft.left) {
		fft.clear()
		return
	}
	for range frames {
		fft.add(0, 0)
	}
}

func (fft *spectrumFFT) addPCM(format spectrumFormat, raw []byte) {
	for len(raw) >= format.block {
		var left, right float64
		for channel, coefficients := range format.weights {
			value := format.sample(raw[channel*format.bytes:])
			left += value * coefficients[0]
			right += value * coefficients[1]
		}
		fft.add(left, right)
		raw = raw[format.block:]
	}
}

func (fft *spectrumFFT) add(left, right float64) {
	if fft.left[fft.position] != 0 || fft.right[fft.position] != 0 {
		fft.nonzero--
	}
	if left != 0 || right != 0 {
		fft.nonzero++
	}
	fft.left[fft.position], fft.right[fft.position] = left, right
	fft.position = (fft.position + 1) & (len(fft.left) - 1)
}

func (fft *spectrumFFT) snapshot() []float64 {
	frame := make([]float64, 2*spectrumBands)
	if fft.nonzero != 0 {
		fft.measure(fft.left, frame[:spectrumBands])
		fft.measure(fft.right, frame[spectrumBands:])
	}
	return frame
}

func (fft *spectrumFFT) measure(input, output []float64) {
	size := len(input)
	for index := range input {
		fft.work[index] = complex(input[(fft.position+index)&(size-1)]*fft.window[index], 0)
	}
	for index, reversed := 1, 0; index < size; index++ {
		bit := size >> 1
		for reversed&bit != 0 {
			reversed ^= bit
			bit >>= 1
		}
		reversed ^= bit
		if index < reversed {
			fft.work[index], fft.work[reversed] = fft.work[reversed], fft.work[index]
		}
	}
	for width := 2; width <= size; width *= 2 {
		half := width / 2
		for start := 0; start < size; start += width {
			for index := range half {
				first := fft.work[start+index]
				second := fft.work[start+index+half] * fft.twiddle[index*size/width]
				fft.work[start+index], fft.work[start+index+half] = first+second, first-second
			}
		}
	}
	for band, span := range fft.bands {
		var peak float64
		for bin := span[0]; bin < span[1]; bin++ {
			peak = max(peak, cmplx.Abs(fft.work[bin])*fft.scale)
		}
		// Поднимаем тихую музыку и убираем пренебрежимо малый шум FFT.
		output[band] = math.Sqrt(math.Min(1, math.Max(0, peak-.0002)))
	}
}
