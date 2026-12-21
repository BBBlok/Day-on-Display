param(
  [Parameter(Mandatory = $true)][string]$CefRoot,
  [Parameter(Mandatory = $true)][string]$CMake,
  [Parameter(Mandatory = $true)][string]$BuildTools,
  [string]$SdkVersion,
  [ValidateSet('x64','x86','arm64')][string]$Architecture = 'x64',
  [switch]$Candidate,
  [pscustomobject]$Product,
  [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$desktop = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$root = (Resolve-Path (Join-Path $desktop '..')).Path
$sdk = (Resolve-Path -LiteralPath $CefRoot).Path.Replace('\', '/')
$cmakeExe = (Resolve-Path -LiteralPath $CMake).Path
$vs = (Resolve-Path -LiteralPath $BuildTools).Path
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1')
$config = Import-PowerShellDataFile (Join-Path $desktop 'cef.psd1')
$target = $config.Targets[$Architecture]
if (!$Candidate) { throw 'Запустите npm run build.' }
if (!$OutputDirectory) { throw 'Укажите отдельный выходной каталог кандидата.' }
$pinned = @{
  'Release/bootstrap.exe' = $target.Bootstrap
  'Release/libcef.dll' = $target.Libcef
  'include/cef_version.h' = $config.Header
}
foreach ($file in $pinned.Keys) {
  if ((Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $sdk $file)).Hash -ne $pinned[$file]) {
    throw "Файл CEF SDK не совпадает с закреплённой версией: $file"
  }
}
$stageName = 'cef-stage08'
if ($Architecture -ne 'x64') { $stageName += "-$Architecture" }
$stage = (New-Item -ItemType Directory -Path (Join-Path $root "work/$stageName") -Force).FullName
$output = (New-Item -ItemType Directory -Path $OutputDirectory).FullName
$native = Join-Path $stage 'adapter-build'

$adapterMode = 'ON'
$sdkArgs = @()
if ($SdkVersion) { $sdkArgs += "-DCMAKE_SYSTEM_VERSION=$SdkVersion" }
& $cmakeExe -S $PSScriptRoot -B $native -G 'Visual Studio 17 2022' -A $target.Platform "-DPROJECT_ARCH=$($target.ProjectArch)" "-DCEF_ROOT=$sdk" "-DCMAKE_GENERATOR_INSTANCE=$vs" @sdkArgs "-DDOD_CEF_CANDIDATE=$adapterMode"
if ($LASTEXITCODE -ne 0) { throw 'Конфигурация адаптера CEF завершилась ошибкой' }
& $cmakeExe --build $native --config Release --target DodCef --parallel 6
if ($LASTEXITCODE -ne 0) { throw 'Сборка адаптера CEF завершилась ошибкой' }

$adapter = Join-Path $native 'Release/DodCef.dll'
if ($Candidate) {
  # Старый MSVC может пропустить параметры /pathmap с предупреждением. Проверяем сам результат.
  $image = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($adapter))
  if ($image -match '[A-Za-z]:[\\/][^\x00\r\n]*\.(?:cc|cpp|h|hpp)\x00') {
    throw 'В диагностике адаптера остались абсолютные пути исходников. Проверьте поддержку /pathmap в MSVC.'
  }
}

$previousCache, $previousArch = $env:GOCACHE, $env:GOARCH
try {
  $env:GOARCH = $target.GoArch
  $env:GOCACHE = Join-Path $stage 'go-cache'
  if (!$Product) { throw 'Для кандидата используйте desktop/package-windows.ps1.' }
  # Go упаковывает .syso напрямую с диска. Сборка не должна менять ресурсы рабочего дерева.
  $source = (New-Item -ItemType Directory -Path (Join-Path (Split-Path $output -Parent) 'go-src')).FullName
  Copy-Item -Path "$desktop/*.go","$desktop/go.mod","$desktop/go.sum","$desktop/media_helper.ps1" -Destination $source
  Copy-Item -LiteralPath "$desktop/internal" -Destination $source -Recurse
  New-Item -ItemType Directory -Path "$source/controls" | Out-Null
  Copy-Item -LiteralPath "$desktop/controls/icon.png" -Destination "$source/controls"
  $kit = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits/10/bin'
  $rc = Get-ChildItem "$kit/10.*/x64/rc.exe" | Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
  $cvtres = Get-ChildItem "$vs/VC/Tools/MSVC/*/bin/Hostx64/x64/cvtres.exe" | Sort-Object { [version]$_.Directory.Parent.Parent.Parent.Name } -Descending | Select-Object -First 1
  if (!$rc -or !$cvtres) { throw 'Не найдены rc.exe Windows SDK и cvtres.exe Visual Studio 2022.' }
  $header = @(
    '#define VERSION_TEXT "' + $Product.version + '"'
    '#define VERSION_WORDS ' + $Product.windowsVersion.Replace('.', ',')
  )
  Set-Content -LiteralPath "$source/product-version.h" -Value $header -Encoding Ascii
  & "$desktop/update-desktop-manifest.ps1" -ResourceCompiler $rc.FullName -ResourceConverter $cvtres.FullName -OutputDirectory $source -GoArch $target.GoArch
  $entry = (New-Item -ItemType Directory -Path "$source/cmd/launcher").FullName
  Copy-Item -Path "$desktop/cmd/launcher/*.go","$source/product-version.h" -Destination $entry
  & "$desktop/update-desktop-manifest.ps1" -ResourceCompiler $rc.FullName -ResourceConverter $cvtres.FullName -OutputDirectory $entry -GoArch $target.GoArch -Launcher
  $candidateLinker = "-H windowsgui -X main.productVersion=$($Product.version)"
  go -C $source build -buildvcs=false -mod=readonly -trimpath -ldflags $candidateLinker -o (Join-Path $output 'DayOnDisplay.exe') .
  if ($LASTEXITCODE -ne 0) { throw 'Сборка приложения завершилась ошибкой' }
} finally {
  $env:GOCACHE, $env:GOARCH = $previousCache, $previousArch
}

$release = Join-Path $sdk 'Release'
Copy-Item -LiteralPath (Join-Path $release 'bootstrap.exe') -Destination (Join-Path $output 'DayOnDisplay.CEF.exe')
Copy-Item -LiteralPath $adapter -Destination (Join-Path $output 'DayOnDisplay.CEF.dll')
foreach ($file in ($config.Binaries + $target.Extra)) {
  Copy-Item -LiteralPath (Join-Path $release $file) -Destination $output
}
$resources = Join-Path $sdk 'Resources'
foreach ($file in 'chrome_100_percent.pak','chrome_200_percent.pak','icudtl.dat','resources.pak') {
  Copy-Item -LiteralPath (Join-Path $resources $file) -Destination $output
}
$localeDirectory = (New-Item -ItemType Directory -Path (Join-Path $output 'locales')).FullName
foreach ($file in $config.LocaleFiles) {
  Copy-Item -LiteralPath (Join-Path $resources "locales/$file") -Destination $localeDirectory
}
Copy-Item -LiteralPath (Join-Path $sdk 'LICENSE.txt') -Destination (Join-Path $output 'LICENSE-CEF.txt')
Copy-Item -LiteralPath (Join-Path $sdk 'CREDITS.html') -Destination (Join-Path $output 'CREDITS-CHROMIUM.html')
# Рядом с EXE нужна автономная справка без ссылок на дерево исходников.
$readme = [IO.File]::ReadAllText((Join-Path $root 'README.md'))
$guide = & (Join-Path $desktop 'guide.ps1') -Page $readme
$guide = $guide -replace '\r?\n', [Environment]::NewLine
[IO.File]::WriteAllText((Join-Path $output 'README.md'), $guide + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))

$web = Join-Path $stage 'web03'
Push-Location $root
try {
  npm.cmd run build:web -- --output-path $web
  if ($LASTEXITCODE -ne 0) { throw 'Не удалось собрать веб-сцену CEF' }
} finally { Pop-Location }
$wallpaper = (New-Item -ItemType Directory -Path (Join-Path $output 'wallpaper')).FullName
foreach ($asset in 'index.html','style.css','tasks.css','wallpaper.bundle.js','locale-ru.bundle.js','locale-es.bundle.js','support-donationalerts.png') {
  $source = Join-Path $web $asset
  if ($asset -ne 'support-donationalerts.png' -or (Test-Path -LiteralPath $source)) {
    Copy-Item -LiteralPath $source -Destination $wallpaper
  }
}
$editor = (New-Item -ItemType Directory -Path (Join-Path $output 'editor')).FullName
foreach ($asset in 'tasks-editor.html','editor.bundle.js','tasks.css','tasks-icon-192.png') {
  Copy-Item -LiteralPath (Join-Path $web $asset) -Destination $editor
}
$controls = (New-Item -ItemType Directory -Path (Join-Path $output 'controls')).FullName
foreach ($asset in 'index.html','panel.css','panel.js') {
  Copy-Item -LiteralPath (Join-Path $desktop "controls/$asset") -Destination $controls
}
