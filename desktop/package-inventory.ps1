param(
  [Parameter(Mandatory)][string]$Package,
  [Parameter(Mandatory)][ValidateSet('x64','x86','arm64')][string]$Architecture
)

$ErrorActionPreference = 'Stop'
$config = Import-PowerShellDataFile (Join-Path $PSScriptRoot 'cef.psd1')
$target = $config.Targets[$Architecture]
$root = Get-Item -LiteralPath $Package -Force
if (!$root.PSIsContainer -or ($root.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Ожидался обычный каталог комплекта.' }
$package = $root.FullName
$entries = @(Get-ChildItem -LiteralPath $package -Force -Recurse)
if ($entries | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }) { throw 'В комплекте обнаружена ссылка.' }
$files = @($entries | Where-Object { !$_.PSIsContainer })
$expectedFiles = @(
  'DayOnDisplay.exe','DayOnDisplay.CEF.exe','DayOnDisplay.CEF.dll','chrome_100_percent.pak','chrome_200_percent.pak','icudtl.dat','resources.pak',
  'LICENSE-CEF.txt','CREDITS-CHROMIUM.html','README.md','Autostart-DayOnDisplay.ps1',
  'wallpaper/index.html','wallpaper/style.css','wallpaper/tasks.css','wallpaper/wallpaper.bundle.js',
  'wallpaper/locale-ru.bundle.js','wallpaper/locale-es.bundle.js',
  'editor/tasks-editor.html','editor/editor.bundle.js','editor/tasks.css','editor/tasks-icon-192.png',
  'controls/index.html','controls/panel.css','controls/panel.js','licenses/Go.txt','licenses/image.txt','licenses/sys.txt'
)
$expectedFiles += $config.Binaries + $target.Extra
if (Test-Path -LiteralPath (Join-Path $package 'wallpaper/support-donationalerts.png') -PathType Leaf) {
  $expectedFiles += 'wallpaper/support-donationalerts.png'
}
$expectedFiles += @($config.LocaleFiles | ForEach-Object { 'locales/' + $_ })
$relative = @($files | ForEach-Object { $_.FullName.Substring($package.Length + 1).Replace('\','/') })
$dirs = @($entries | Where-Object PSIsContainer | ForEach-Object { $_.FullName.Substring($package.Length + 1) })
if (Compare-Object @('controls','editor','licenses','locales','wallpaper') $dirs -CaseSensitive) { throw 'Посторонние или отсутствующие каталоги в комплекте.' }
$different = Compare-Object $expectedFiles $relative -CaseSensitive
if ($different) { throw "Состав кандидата не совпал с перечнем: $($different | Out-String)" }
# Мастер вызывает Windows PowerShell 5.1. Без BOM он читает кириллицу в системной кодировке.
$scriptFile = Join-Path $package 'Autostart-DayOnDisplay.ps1'
$bytes = [IO.File]::ReadAllBytes($scriptFile)
if ($bytes.Length -lt 3 -or $bytes[0] -ne 239 -or $bytes[1] -ne 187 -or $bytes[2] -ne 191) {
  throw 'Autostart-DayOnDisplay.ps1 должен быть в UTF-8 с BOM для Windows PowerShell 5.1.'
}
# Проверяем синтаксис системным парсером, не исполняя содержимое комплекта.
$check = @'
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile('__SCRIPT__', [ref]$null, [ref]$errors)
if ($errors.Count) { throw $errors[0].Message }
'@
if ([regex]::Matches($check, '__SCRIPT__').Count -ne 1) { throw 'Ожидался один путь в шаблоне проверки автозапуска.' }
$check = $check.Replace('__SCRIPT__', $scriptFile.Replace("'", "''"))
& "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -EncodedCommand ([Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($check)))
if ($LASTEXITCODE) { throw 'Windows PowerShell не смог разобрать Autostart-DayOnDisplay.ps1.' }
# Порядок в описи одинаков при любой локали сборщика.
[Array]::Sort($relative, [StringComparer]::Ordinal)
foreach ($path in $relative) {
  $file = Get-Item -LiteralPath (Join-Path $package $path) -Force
  $item = [ordered]@{
    path = $path
    size = $file.Length
    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash
  }
  if ($file.Extension -in '.exe','.dll') {
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($file.FullName))
    try {
      if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Неверный заголовок: $($item.path)" }
      $reader.BaseStream.Position = 0x3c
      $reader.BaseStream.Position = $reader.ReadUInt32()
      if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne $target.Machine) { throw "Ожидался PE ${Architecture}: $($item.path)" }
    } finally { $reader.Dispose() }
    $signature = Get-AuthenticodeSignature -LiteralPath $file.FullName
    $item.machine = $Architecture
    $item.version = $file.VersionInfo.FileVersion
    $item.signature = [string]$signature.Status
    $item.signer = if ($signature.SignerCertificate) { $signature.SignerCertificate.Subject } else { $null }
  }
  [pscustomobject]$item
}
