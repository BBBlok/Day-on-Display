[CmdletBinding()]
param(
  [ValidateNotNullOrEmpty()][string]$ReleaseTag,
  [ValidateSet('x64','x86','arm64')][string]$Architecture = 'x64',
  [string]$CefRoot,
  [string]$CMake,
  [string]$BuildTools
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$work = Join-Path $root 'work'
$prerequisites = Join-Path $work 'cef-stage02'
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1')
$config = Import-PowerShellDataFile (Join-Path $PSScriptRoot 'cef.psd1')
$Architecture = $Architecture.ToLowerInvariant()
$target = $config.Targets[$Architecture]
if ($env:GITHUB_ACTIONS -eq 'true' -and $env:GITHUB_REF_TYPE -eq 'tag') {
  if (!$env:GITHUB_REF_NAME -or ($ReleaseTag -and $ReleaseTag -cne $env:GITHUB_REF_NAME)) {
    throw 'Не удалось подтвердить тег события GitHub.'
  }
  $ReleaseTag = $env:GITHUB_REF_NAME
}
if (!$CefRoot) {
  $sdkDirectory = Join-Path $root $config.SdkDirectory
  $CefRoot = Join-Path $sdkDirectory "cef_binary_$($config.Version)_$($target.Sdk)"
  if (!(Test-Path -LiteralPath $CefRoot -PathType Container)) { throw "Укажите CefRoot с распакованным Standard SDK CEF $($config.Version) для $Architecture." }
}
if (!$CMake) {
  $CMake = Join-Path $prerequisites 'tools/cmake-3.31.8-windows-x86_64/bin/cmake.exe'
  if (!(Test-Path -LiteralPath $CMake -PathType Leaf)) {
    $cmakeCommand = Get-Command cmake.exe -ErrorAction SilentlyContinue
    if (!$cmakeCommand) { throw 'Укажите путь CMake к cmake.exe.' }
    $CMake = $cmakeCommand.Source
  }
}
if (!$BuildTools) {
  $finder = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  if (Test-Path -LiteralPath $finder -PathType Leaf) {
    $components = @('Microsoft.VisualStudio.Component.VC.Tools.x86.x64')
    if ($Architecture -eq 'arm64') { $components += 'Microsoft.VisualStudio.Component.VC.Tools.ARM64' }
    $BuildTools = & $finder -latest -products '*' -version '[17.0,18.0)' -requires @components -property installationPath
  }
  if (!$BuildTools -and $Architecture -eq 'arm64') { throw 'Для ARM64 установите MSVC v143 x64/x86 и ARM64/ARM64EC в одном экземпляре Build Tools 2022.' }
  if (!$BuildTools) { throw 'Укажите BuildTools с Visual Studio 2022 и инструментами C++ x64.' }
}

function Assert-NormalDirectory([string]$path) {
  if (Test-Path -LiteralPath $path) {
    $item = Get-Item -LiteralPath $path -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Resolve-Path -LiteralPath $path).Path -ine $path) {
      throw "Ожидался обычный каталог проекта: $path"
    }
  }
}

function Move-VerifiedPackage($result, $output, $previous, $name, $report) {
  $oldLocal = Join-Path $previous 'local'
  $newLocal = Join-Path $result 'local'
  Assert-NormalDirectory $output
  Assert-NormalDirectory (Join-Path $output 'local')
  if (Test-Path -LiteralPath $newLocal) { throw 'В новом комплекте уже есть local.' }
  if (Test-Path -LiteralPath $previous) { throw "Путь резерва занят: $previous" }
  if (Test-Path -LiteralPath $output) { Move-Item -LiteralPath $output -Destination $previous }
  $moved = $false
  try {
    if (Test-Path -LiteralPath $oldLocal) { Move-Item -LiteralPath $oldLocal -Destination $newLocal }
    Move-Item -LiteralPath $result -Destination $output
    $moved = $true
    $hashes = Get-FileHash -LiteralPath (Join-Path $output 'DayOnDisplay.exe'),(Join-Path $output $name) -Algorithm SHA256
    if ($hashes[0].Hash -ne $report.launcherSha256) { throw 'После переноса изменился SHA-256 запускателя.' }
    if ($hashes[1].Hash -ne $report.setupSha256) { throw 'После переноса изменился SHA-256 Setup.' }
  } catch {
    if ($moved) { Move-Item -LiteralPath $output -Destination $result }
    if (Test-Path -LiteralPath $newLocal) { Move-Item -LiteralPath $newLocal -Destination $oldLocal }
    if (Test-Path -LiteralPath $previous) { Move-Item -LiteralPath $previous -Destination $output }
    throw
  }
  return $hashes
}

function Remove-BuildWorkspace {
  foreach ($path in $work,$stage,$temporary) { Assert-NormalDirectory $path }
  if ((Split-Path -Parent $temporary) -ine $stage -or (Split-Path -Leaf $temporary) -notmatch '^build-[0-9a-f]{32}$') {
    throw "Небезопасный путь временного каталога: $temporary"
  }
  # В каталоге этой операции после переноса остаются только исходники Go и прежний комплект.
  $allowed = @{}
  foreach ($file in (Get-ChildItem -Path "$PSScriptRoot/*.go","$PSScriptRoot/cmd/launcher/*.go" -File) +
                    @(Get-ChildItem -LiteralPath "$PSScriptRoot/internal" -Force -Recurse)) {
    $allowed['go-src' + $file.FullName.Substring($PSScriptRoot.Length)] = $file.PSIsContainer
  }
  foreach ($dir in 'go-src','go-src\internal','go-src\controls','go-src\cmd','go-src\cmd\launcher','previous','previous\payload') {
    $allowed[$dir] = $true
  }
  foreach ($file in 'go.mod','go.sum','media_helper.ps1','controls\icon.png') { $allowed["go-src\$file"] = $false }
  foreach ($dir in 'go-src','go-src\cmd\launcher') {
    foreach ($file in 'product-version.h','day-on-display.ico',"desktop_manifest_windows_$($target.GoArch).syso") {
      $allowed["$dir\$file"] = $false
    }
  }
  foreach ($file in $name,'DayOnDisplay.exe','Uninstall.exe','payload.json','package-audit.json') { $allowed["previous\$file"] = $false }
  foreach ($file in $inventory) {
    $path = Join-Path 'previous\payload' $file.path
    $allowed[$path] = $false
    $allowed[(Split-Path -Parent $path)] = $true
  }
  # Не спускаемся в ссылки. До конца проверки ничего не удаляем.
  $dirs = [Collections.Generic.List[string]]::new()
  $dirs.Add($temporary)
  $files = [Collections.Generic.List[string]]::new()
  for ($i = 0; $i -lt $dirs.Count; $i++) {
    foreach ($item in Get-ChildItem -LiteralPath $dirs[$i] -Force) {
      $relative = $item.FullName.Substring($temporary.Length + 1)
      if ($item.LinkType -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
          !$allowed.ContainsKey($relative) -or $allowed[$relative] -ne $item.PSIsContainer) {
        throw "Посторонний объект или ссылка: $relative"
      }
      if ($item.PSIsContainer) { $dirs.Add($item.FullName) } else { $files.Add($item.FullName) }
    }
  }
  if (Test-Path -LiteralPath $previous) {
    & "$PSScriptRoot/verify-setup.ps1" -Package $previous -Architecture $Architecture | Out-Null
  }
  foreach ($file in $files) { Remove-Item -LiteralPath $file -Force }
  for ($i = $dirs.Count - 1; $i -ge 0; $i--) { [IO.Directory]::Delete($dirs[$i]) }
}

$suffix = if ($Architecture -eq 'x64') { '' } else { "-$Architecture" }
$stage = Join-Path $work "cef-stage08$suffix"
$output = if ($suffix) { Join-Path $work "package$suffix" } else { Join-Path $root 'build' }
foreach ($path in $work,$stage,$output) { Assert-NormalDirectory $path }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
$outputExe = Join-Path $output 'DayOnDisplay.exe'
if (((Test-Path -LiteralPath "$output/DodCef.exe") -or (Test-Path -LiteralPath "$output/DayOnDisplay.CEF.exe"))) {
  $registered = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object {
    $_.Actions.Execute -contains $outputExe
  }
  if ($registered) { throw 'Эта папка используется задачей входа. Для сборки выберите другой каталог проекта.' }
}
$protectedExe = @($outputExe, (Join-Path $output 'payload/DayOnDisplay.exe'))
if (Get-Process -Name DayOnDisplay -ErrorAction SilentlyContinue | Where-Object { $_.Path -in $protectedExe }) {
  throw 'Выберите другой каталог сборки или завершите экземпляр, запущенный из каталога назначения.'
}

Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
$sharedCache = Join-Path $work 'cache'
Assert-NormalDirectory $sharedCache
New-Item -ItemType Directory -Path $sharedCache -Force | Out-Null
$guard = [IO.File]::Open((Join-Path $sharedCache 'package-build.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
$temporary = $null
$previous = $null
$oldOS, $oldArch, $oldModules = $env:GOOS, $env:GOARCH, $env:GOMODCACHE
try {
  $temporary = (New-Item -ItemType Directory -Path (Join-Path $stage ('build-' + [guid]::NewGuid().ToString('N')))).FullName
  $result = (New-Item -ItemType Directory -Path (Join-Path $temporary 'result')).FullName
  $package = Join-Path $temporary 'payload'
  $previous = Join-Path $temporary 'previous'
  if (!$env:GOMODCACHE) { $env:GOMODCACHE = Join-Path $work 'cache/go-mod' }
  $tagArgs = @()
  if ($ReleaseTag) { $tagArgs += $ReleaseTag }
  $oldCache = $env:GOCACHE
  try {
    $env:GOCACHE = Join-Path $sharedCache 'go-version'
    $env:GOOS = 'windows'
    $env:GOARCH = go env GOHOSTARCH
    $json = go -C $PSScriptRoot run ./cmd/buildversion @tagArgs
    if ($LASTEXITCODE -ne 0) { throw 'Версия не прошла проверку.' }
    $product = $json | ConvertFrom-Json
  } finally { $env:GOCACHE = $oldCache }
  $env:GOARCH = $target.GoArch
  Write-Host "[1/4] Собираем Day on Display ($Architecture). Итоговый каталог — $output"
  Write-Host "В $stage останутся промежуточные файлы для повторной сборки."
  & (Join-Path $PSScriptRoot 'cef-probe/build.ps1') -Candidate -Product $product -Architecture $Architecture -OutputDirectory $package -CefRoot $CefRoot -CMake $CMake -BuildTools $BuildTools

  Write-Host "[2/4] Добавляем лицензии, проверяем состав, архитектуру и подписи файлов."
  $licenses = (New-Item -ItemType Directory -Path (Join-Path $package 'licenses')).FullName
  $goRoot = go env GOROOT
  if ($LASTEXITCODE -ne 0) { throw 'Не найден каталог Go для лицензии.' }
  Copy-Item -LiteralPath (Join-Path $goRoot 'LICENSE') -Destination (Join-Path $licenses 'Go.txt')
  foreach ($module in 'golang.org/x/image','golang.org/x/sys') {
    $moduleDir = go -C $PSScriptRoot list -m -f '{{.Dir}}' $module
    if ($LASTEXITCODE -ne 0 -or !$moduleDir) { throw "Не найдена лицензия Go-модуля $module" }
    Copy-Item -LiteralPath (Join-Path $moduleDir 'LICENSE') -Destination (Join-Path $licenses ((Split-Path $module -Leaf) + '.txt'))
  }
  Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Autostart-DayOnDisplay.ps1') -Destination $package

  $inventory = @(& "$PSScriptRoot/package-inventory.ps1" -Package $package -Architecture $Architecture)
  $info = (Get-Item -LiteralPath "$package/DayOnDisplay.exe").VersionInfo
  $words = $info.FileMajorPart,$info.FileMinorPart,$info.FileBuildPart,$info.FilePrivatePart -join '.'
  $productWords = $info.ProductMajorPart,$info.ProductMinorPart,$info.ProductBuildPart,$info.ProductPrivatePart -join '.'
  if ($info.FileVersion -cne $product.version -or $info.ProductVersion -cne $product.version -or
      $words -cne $product.windowsVersion -or $productWords -cne $product.windowsVersion) {
    throw "Неверная версия DayOnDisplay.exe: $($info.FileVersion) ($words)"
  }
  $bytes = [long]($inventory | Measure-Object -Property size -Sum).Sum
  $manifest = [ordered]@{
    schema = 1
    version = $product.version
    channel = $product.channel
    windowsVersion = $product.windowsVersion
    architecture = $Architecture
    cef = $config.Version
    payloadBytes = $bytes
    files = @($inventory | ForEach-Object { [ordered]@{ path = $_.path; size = $_.size; sha256 = $_.sha256 } })
  }
  $manifestPath = Join-Path $result 'payload.json'
  [IO.File]::WriteAllText($manifestPath, ($manifest | ConvertTo-Json -Depth 5))
  Write-Host "[3/4] Собираем запускатель и установщик Inno Setup."
  $launcher = Join-Path $result 'DayOnDisplay.exe'
  $env:GOCACHE = Join-Path $sharedCache 'go-version'
  try {
    go -C "$temporary/go-src" build -buildvcs=false -mod=readonly -trimpath -ldflags '-H windowsgui' -o $launcher ./cmd/launcher
    if ($LASTEXITCODE) { throw 'Ошибка сборки запускателя' }
  } finally { $env:GOCACHE = $oldCache }
  Move-Item -LiteralPath $package -Destination $result
  & "$PSScriptRoot/installer/build-setup.ps1" -Directory $result
  $name = "Day-on-Display-Setup-$Architecture.exe"
  Write-Host "[4/4] Проверяем хеши и переносим комплект в $output"
  $report = [ordered]@{
    version = $product.version
    channel = $product.channel
    payloadSha256 = (Get-FileHash -LiteralPath $manifestPath).Hash
    cef = $config.Version
    architecture = $Architecture
    launcherSha256 = (Get-FileHash -LiteralPath $launcher).Hash
    launcherProtocol = 2
    uninstallSha256 = (Get-FileHash -LiteralPath "$result/Uninstall.exe").Hash
    uninstallBytes = (Get-Item -LiteralPath "$result/Uninstall.exe").Length
    launcherBytes = (Get-Item -LiteralPath $launcher).Length
    setupSha256 = (Get-FileHash -LiteralPath "$result/$name").Hash
    files = $inventory
  }
  [IO.File]::WriteAllText((Join-Path $result 'package-audit.json'), ($report | ConvertTo-Json -Depth 5))
  & "$PSScriptRoot/verify-setup.ps1" -Package $result -Architecture $Architecture | Out-Null

  $hashes = Move-VerifiedPackage $result $output $previous $name $report
  try { Remove-BuildWorkspace } catch { Write-Warning "Очистка остановлена. Проверьте $temporary. $_" }
} catch {
  if ($temporary) { Write-Warning "Проверьте материалы незавершённой сборки в $temporary" }
  throw
} finally {
  $env:GOOS, $env:GOARCH, $env:GOMODCACHE = $oldOS, $oldArch, $oldModules
  $guard.Dispose()
}
Write-Host "Сборка $Architecture готова."
foreach ($file in $hashes) {
  Write-Host $file.Path
  Write-Host "SHA-256  $($file.Hash)"
}
