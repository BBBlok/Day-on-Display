# Закрытый протокол с Go-хостом. Каждая строка запроса даёт один ответ.
param([int]$mediaCoverInputLimit)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)

function Write-Reply($reply) {
    [Console]::Out.WriteLine(($reply | ConvertTo-Json -Compress -Depth 5))
}

function Wait-WinRT($operation, [type]$type) {
    if (-not $script:awaiters.ContainsKey($type)) {
        $script:awaiters[$type] = $script:asTask.MakeGenericMethod($type)
    }
    $task = $script:awaiters[$type].Invoke($null, [object[]]@($operation))
    if (-not $task.Wait(1200)) {
        try { $operation.Cancel() } catch { }
        throw 'Истекло время ожидания Windows Media Control'
    }
    return $task.GetAwaiter().GetResult()
}

function Get-TrackIdentity($session, $properties) {
    # JSON сохраняет границы полей даже при совпадающих разделителях в строках.
    return ConvertTo-Json -Compress -InputObject @(
        [string]$session.SourceAppUserModelId,
        [string]$properties.Title,
        [string]$properties.Artist,
        [string]$properties.AlbumTitle,
        [uint32]$properties.TrackNumber
    )
}

function Get-SessionControls($playback, [string]$state) {
    $controls = $playback.Controls
    return @{
        previous = [bool]$controls.IsPreviousEnabled
        next = [bool]$controls.IsNextEnabled
        playPause = [bool]($controls.IsPlayPauseToggleEnabled -or
            ($state -eq 'playing' -and $controls.IsPauseEnabled) -or
            ($state -ne 'playing' -and $controls.IsPlayEnabled))
    }
}

function Get-PlaybackState($playback) {
    switch ([string]$playback.PlaybackStatus) {
        'Playing' { return 'playing' }
        'Paused' { return 'paused' }
        default { return 'stopped' }
    }
}

function Limit-Text([string]$value) {
    if ($value.Length -le 512) { return $value }
    return $value.Substring(0, 512)
}

function Get-Thumbnail($reference) {
    if ($null -eq $reference) { return '' }
    $opened = $null
    $stream = $null
    $stop = $null
    try {
        $opened = Wait-WinRT ($reference.OpenReadAsync()) $script:thumbnailType
        if ($null -eq $opened) { return '' }
        # PowerShell 5.1 видит интерфейсный результат как __ComObject.
        # Методы берём у объявленных WinRT-интерфейсов.
        $stream = $script:asStream.Invoke($null, [object[]]@($opened))
        $size = $stream.Length
        if ($size -lt 1 -or $size -gt $mediaCoverInputLimit) { return '' }
        $mime = ([string]$script:contentType.GetValue($opened, $null)).Split(',')[0].Trim().ToLowerInvariant()
        if ($mime -in @('image/jpg', 'image/jpe')) { $mime = 'image/jpeg' }
        if ($mime -notin @('image/jpeg', 'image/png', 'image/webp', 'image/gif')) { return '' }
        $bytes = New-Object byte[] $size
        $stop = New-Object System.Threading.CancellationTokenSource(1200)
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $offset = 0
        while ($offset -lt $bytes.Length) {
            $pending = $stream.ReadAsync($bytes, $offset, $bytes.Length - $offset, $stop.Token)
            $left = 1200 - [int]$watch.ElapsedMilliseconds
            if ($left -le 0 -or -not $pending.Wait($left) -or $pending.Result -le 0) { return '' }
            $offset += $pending.Result
        }
        return 'data:' + $mime + ';base64,' + [Convert]::ToBase64String($bytes)
    } catch {
        return ''
    } finally {
        if ($null -ne $stop) { $stop.Dispose() }
        if ($null -ne $stream) { try { $stream.Dispose() } catch { } }
    }
}

function Reset-Track {
    $script:identity = ''
    $script:token = ''
    $script:thumbnail = ''
    $script:thumbnailReferenceAvailable = $false
    $script:pendingCoverFingerprint = ''
    $script:thumbnailRetries = 0
    $script:timelineKey = ''
    $script:timelinePosition = 0.0
}

function Reset-Session {
    $script:session = $null
    $script:sessionId = ''
    Reset-Track
}

$script:coverBySource = @{}
$script:timelineRevision = [long]0

function Update-TrackThumbnail($session, $properties, [string]$identity, [string]$candidate) {
    if (-not $candidate) {
        if ($script:pendingCoverFingerprint) { $script:thumbnail = '' }
        $script:pendingCoverFingerprint = ''
        return
    }
    $source = [string]$session.SourceAppUserModelId
    $artist = if ($properties.AlbumArtist) { [string]$properties.AlbumArtist } else { [string]$properties.Artist }
    $artist = $artist.Trim()
    $album = ''
    $albumTitle = ([string]$properties.AlbumTitle).Trim()
    if ($albumTitle -and $artist) {
        $album = ConvertTo-Json -Compress -InputObject @($albumTitle, $artist)
    }
    $hash = [Security.Cryptography.SHA256]::Create()
    try {
        $fingerprint = [Convert]::ToBase64String($hash.ComputeHash([Text.Encoding]::ASCII.GetBytes($candidate)))
    } finally { $hash.Dispose() }
    $previous = $script:coverBySource[$source]
    # Совпавшую картинку без подтверждённого общего альбома проверяем повторно в пределах того же экземпляра сессии.
    if ($null -ne $previous -and $previous.identity -cne $identity -and
        $previous.fingerprint -ceq $fingerprint -and (-not $album -or $previous.album -cne $album)) {
        if (-not $script:sessionId -or $previous.sessionId -cne $script:sessionId -or -not $artist -or $previous.artist -cne $artist -or ($album -and $previous.album)) {
            return
        }
        if ($script:pendingCoverFingerprint -cne $fingerprint) {
            $script:pendingCoverFingerprint = $fingerprint
            return
        }
    }
    $script:pendingCoverFingerprint = ''
    if ($null -eq $previous -and $script:coverBySource.Count -ge 16) {
        $script:coverBySource.Clear()
    }
    $script:coverBySource[$source] = @{ sessionId = $script:sessionId; identity = $identity; fingerprint = $fingerprint; album = $album; artist = $artist }
    $script:thumbnail = $candidate
}

function New-EmptySnapshot {
    return @{
        enabled = $true
        sessionId = ''
        token = ''
        title = ''
        artist = ''
        album = ''
        thumbnail = ''
        state = 'stopped'
        position = 0.0
        duration = 0.0
        hasTimeline = $false
        timelineRevision = 0
        rate = 1.0
        controls = @{ previous = $false; playPause = $false; next = $false }
    }
}

function Get-MediaSnapshot {
    $snapshot = New-EmptySnapshot
    $current = $script:manager.GetCurrentSession()
    if ($null -eq $current) {
        Reset-Session
        return $snapshot
    }
    if (-not [object]::ReferenceEquals($script:session, $current)) {
        Reset-Session
        $script:session = $current
        $script:sessionId = [Guid]::NewGuid().ToString('N')
    }
    $snapshot.sessionId = $script:sessionId
    try { $properties = Wait-WinRT ($current.TryGetMediaPropertiesAsync()) $script:propertiesType }
    catch { $properties = $null }
    if (-not [object]::ReferenceEquals($current, $script:manager.GetCurrentSession())) {
        Reset-Session
        return New-EmptySnapshot
    }
    $playback = $current.GetPlaybackInfo()
    if ($playback.PlaybackStatus -eq 'Closed') {
        Reset-Session
        return New-EmptySnapshot
    }
    if ((Get-PlaybackState $playback) -eq 'stopped' -or $null -eq $properties -or
        [string]::IsNullOrWhiteSpace([string]$properties.Title)) { return $snapshot }
    $identity = Get-TrackIdentity $current $properties
    $newTrack = $script:identity -cne $identity
    if ($newTrack) {
        Reset-Track
        $script:identity = $identity
        $script:token = [Guid]::NewGuid().ToString('N')
    }
    $hasThumbnailReference = $null -ne $properties.Thumbnail
    $thumbnailReferenceAppeared = $hasThumbnailReference -and -not $script:thumbnailReferenceAvailable
    if ($thumbnailReferenceAppeared) {
        $script:thumbnailRetries = 5
        $script:nextThumbnail = [DateTimeOffset]::MinValue
    }
    if (-not $hasThumbnailReference) { $script:pendingCoverFingerprint = '' }
    $script:thumbnailReferenceAvailable = $hasThumbnailReference
    # Первый снимок нового трека отдаёт текст и сообщает хосту, можно ли сразу запросить картинку.
    $coverReadMs = $null
    if (-not $newTrack -and $hasThumbnailReference -and $script:thumbnailRetries -gt 0 -and [DateTimeOffset]::UtcNow -ge $script:nextThumbnail) {
        $coverWatch = [Diagnostics.Stopwatch]::StartNew()
        $candidate = Get-Thumbnail $properties.Thumbnail
        $coverReadMs = $coverWatch.ElapsedMilliseconds
        # Пока читали картинку, выбранный трек мог смениться.
        try { $latest = Wait-WinRT ($current.TryGetMediaPropertiesAsync()) $script:propertiesType }
        catch { $latest = $null }
        if (-not [object]::ReferenceEquals($current, $script:manager.GetCurrentSession())) {
            Reset-Session
            return New-EmptySnapshot
        }
        $playback = $current.GetPlaybackInfo()
        if ($null -eq $latest -or (Get-TrackIdentity $current $latest) -cne $identity) {
            if ($playback.PlaybackStatus -eq 'Closed') {
                Reset-Session
                return New-EmptySnapshot
            }
            return $snapshot
        }
        Update-TrackThumbnail $current $properties $identity $candidate
        # После первого пустого или сомнительного чтения перепроверяем на следующем опросе хоста.
        $retryDelay = if ($script:thumbnailRetries -eq 5 -and (-not $script:thumbnail -or $script:pendingCoverFingerprint)) { 0 } else { 2000 }
        $script:thumbnailRetries--
        $script:nextThumbnail = [DateTimeOffset]::UtcNow.AddMilliseconds($retryDelay)
    }
    if (-not [object]::ReferenceEquals($current, $script:manager.GetCurrentSession())) {
        Reset-Session
        return New-EmptySnapshot
    }
    if ($playback.PlaybackStatus -eq 'Closed') {
        Reset-Session
        return New-EmptySnapshot
    }
    $state = Get-PlaybackState $playback
    if ($state -eq 'stopped') { return $snapshot }
    $snapshot.token = $script:token
    $snapshot.title = Limit-Text $properties.Title
    $snapshot.artist = Limit-Text $properties.Artist
    if (-not $snapshot.artist) { $snapshot.artist = Limit-Text $properties.AlbumArtist }
    $snapshot.album = Limit-Text $properties.AlbumTitle
    $snapshot.thumbnail = $script:thumbnail
    $snapshot.coverPending = $hasThumbnailReference -and $script:thumbnailRetries -gt 0 -and -not $script:thumbnail
    if ($newTrack -or $thumbnailReferenceAppeared) { $snapshot.coverReference = $hasThumbnailReference }
    if ($null -ne $coverReadMs) {
        $snapshot.coverReadMs = $coverReadMs
        $snapshot.coverReadData = -not [string]::IsNullOrEmpty($candidate)
    }
    $snapshot.state = $state
    $snapshot.controls = Get-SessionControls $playback $snapshot.state
    $rate = $playback.PlaybackRate
    if ($null -eq $rate -or $rate -le 0 -or [double]::IsNaN($rate) -or [double]::IsInfinity($rate)) { $rate = 1.0 }
    $snapshot.rate = $rate
    try { $timeline = $current.GetTimelineProperties() } catch { $timeline = $null }
    if ($null -ne $timeline -and $timeline.EndTime -gt $timeline.StartTime) {
        $duration = ($timeline.EndTime - $timeline.StartTime).TotalSeconds
        $snapshot.hasTimeline = $true
        $snapshot.duration = $duration
        $key = '{0}|{1}|{2}|{3}|{4}|{5}' -f $timeline.StartTime.Ticks, $timeline.EndTime.Ticks,
            $timeline.Position.Ticks, $timeline.LastUpdatedTime.UtcTicks, $snapshot.state, $rate
        if ($script:timelineKey -cne $key) {
            $position = ($timeline.Position - $timeline.StartTime).TotalSeconds
            $elapsed = ([DateTimeOffset]::UtcNow - $timeline.LastUpdatedTime).TotalSeconds
            if ($snapshot.state -eq 'playing' -and $elapsed -ge 0 -and $elapsed -lt $duration) {
                $position += $elapsed * $rate
            }
            $script:timelinePosition = [Math]::Max(0.0, [Math]::Min($position, $duration))
            $script:timelineKey = $key
            $script:timelineRevision++
        }
        $snapshot.position = $script:timelinePosition
        $snapshot.timelineRevision = $script:timelineRevision
    } else {
        $script:timelineKey = ''
    }
    if (-not [object]::ReferenceEquals($current, $script:manager.GetCurrentSession())) {
        Reset-Session
        return New-EmptySnapshot
    }
    return $snapshot
}

function Invoke-MediaCommand([string]$action, [string]$token) {
    if (-not $token -or $script:token -cne $token) { return }
    $target = $script:manager.GetCurrentSession()
    if ($null -eq $target -or -not [object]::ReferenceEquals($script:session, $target)) { return }
    $properties = Wait-WinRT ($target.TryGetMediaPropertiesAsync()) $script:propertiesType
    if ($null -eq $properties -or (Get-TrackIdentity $target $properties) -cne $script:identity) { return }
    # Пока WinRT загружал метаданные, фокус мог перейти к другому плееру.
    if (-not [object]::ReferenceEquals($target, $script:manager.GetCurrentSession())) { return }
    $playback = $target.GetPlaybackInfo()
    if ((Get-PlaybackState $playback) -eq 'stopped') { return }
    $controls = $playback.Controls
    $operation = $null
    switch -CaseSensitive ($action) {
        'prev' { if ($controls.IsPreviousEnabled) { $operation = $target.TrySkipPreviousAsync() } }
        'next' { if ($controls.IsNextEnabled) { $operation = $target.TrySkipNextAsync() } }
        'playpause' {
            if ($controls.IsPlayPauseToggleEnabled) {
                $operation = $target.TryTogglePlayPauseAsync()
            } elseif ((Get-PlaybackState $playback) -eq 'playing') {
                if ($controls.IsPauseEnabled) { $operation = $target.TryPauseAsync() }
            } elseif ($controls.IsPlayEnabled) {
                $operation = $target.TryPlayAsync()
            }
        }
    }
    if ($null -ne $operation) {
        # Ответ команды намеренно не заменяет фактическое состояние плеера.
        $null = Wait-WinRT $operation ([bool])
    }
}

try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $script:managerType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
    $script:propertiesType = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]
    $script:thumbnailType = [Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $streamType = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $contentType = [Windows.Storage.Streams.IContentTypeProvider, Windows.Storage.Streams, ContentType=WindowsRuntime]
    $script:asStream = [System.IO.WindowsRuntimeStreamExtensions].GetMethod('AsStream', [type[]]@($streamType))
    $script:contentType = $contentType.GetProperty('ContentType')
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and $_.GetGenericArguments().Length -eq 1 -and
            $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    } | Select-Object -First 1
    if ($null -eq $script:asTask) { throw 'Не найдена проекция IAsyncOperation' }
    $script:awaiters = @{}
    $script:manager = Wait-WinRT ($script:managerType::RequestAsync()) $script:managerType
    if ($null -eq $script:manager) { throw 'Windows не предоставила менеджер медиасессий' }
} catch {
    Write-Reply @{ error = 'Windows Media Control недоступен: ' + $_.Exception.GetType().Name }
    exit 1
}

Reset-Session
$sentThumbnail = $null
$sentToken = $null
while ($null -ne ($line = [Console]::In.ReadLine())) {
    try {
        $request = ConvertFrom-Json -InputObject $line
        if ($request.action -cin @('prev', 'playpause', 'next')) {
            # Уходящая сессия не превращает отказ команды в изменение playback.
            try { Invoke-MediaCommand $request.action $request.token } catch { }
        }
        $snapshot = Get-MediaSnapshot
        if ($snapshot.token -ceq $sentToken -and $snapshot.thumbnail -ceq $sentThumbnail) {
            $snapshot.Remove('thumbnail')
        } else {
            $sentToken = $snapshot.token
            $sentThumbnail = $snapshot.thumbnail
        }
        Write-Reply @{ snapshot = $snapshot }
    } catch {
        Reset-Session
        $sentToken = $null
        $sentThumbnail = $null
        Write-Reply @{ snapshot = (New-EmptySnapshot) }
    }
}
