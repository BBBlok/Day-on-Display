param(
  [Parameter(Mandatory = $true)][string]$Package,
  [string]$Installed,
  [ValidateSet('x64','x86','arm64')][string]$Architecture = 'x64'
)

$ErrorActionPreference = 'Stop'
$packageDir = (Resolve-Path -LiteralPath $Package).Path
$setup = Join-Path $packageDir "Day-on-Display-Setup-$Architecture.exe"
$audit = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $packageDir 'package-audit.json') | ConvertFrom-Json
$manifestPath = Join-Path $packageDir 'payload.json'
$manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
# Сверяем контракт Setup до обхода payload. Лабораторные сборки отмены и подготовки не подходят для поставки.
$productID = @(Select-String -LiteralPath "$PSScriptRoot/installer/windows.iss" -Pattern '^#define ProductID "([^"]+)"$')
if ($productID.Count -ne 1) { throw 'Не найден единый ProductID.' }
$expected = @{
  schema = 1
  installSchema = 1
  dataSchema = 1
  launcherProtocol = 2
  stageProtocol = 1
  compiler = '7.1.1'
  appId = $productID[0].Matches[0].Groups[1].Value
}
foreach ($field in $expected.Keys) {
  $value = $manifest.$field
  $valid = if ($expected[$field] -is [string]) {
    $expected[$field].Equals($value)
  } else {
    ($value -is [int] -or $value -is [long]) -and $value -eq $expected[$field]
  }
  if (!$valid) { throw "Несовместимая опись Setup ($field)." }
}
if ($manifest.architecture -cne $Architecture -or $audit.architecture -cne $Architecture -or
    (Get-FileHash -LiteralPath $manifestPath).Hash -cne $audit.payloadSha256 -or
    $manifest.version -cne $audit.version -or $manifest.channel -cne $audit.channel -or $manifest.cef -cne $audit.cef) {
  throw 'Опись полезной нагрузки не согласуется с архитектурой или отчётом.'
}
if ($manifest.entries.Count -ne 2 -or ($manifest.entries.path -join ',') -cne 'DayOnDisplay.exe,Uninstall.exe') {throw 'Неверная опись входов'}
foreach($file in $manifest.entries){
  if($file.size -ne $audit.launcherBytes -or $file.sha256 -ine $audit.launcherSha256){throw 'Вход расходится с описью'}
}
$clean = Join-Path $packageDir 'payload'
$actual = @(& "$PSScriptRoot/package-inventory.ps1" -Package $clean -Architecture $Architecture)
if ($manifest.payloadBytes -ne ($actual | Measure-Object size -Sum).Sum) { throw 'Не совпадает размер полезной нагрузки.' }
foreach ($list in $manifest.files,$audit.files) {
  if ($actual.Count -ne $list.Count -or (Compare-Object $actual $list -Property path,size,sha256 -CaseSensitive)) {
    throw 'Комплект расходится с описью файлов.'
  }
}
function Assert-ProductVersion([string]$Path, [string]$Description) {
  $info = (Get-Item -LiteralPath $Path).VersionInfo
  $fileText = $info.FileVersion
  $productText = $info.ProductVersion
  if ($Description) {
    if ($info.FileDescription -cne $Description -or $info.ProductName -cne 'Day on Display') {
      throw "Неверное имя $Path"
    }
  } else {
    # Inno дополняет обе текстовые версии справа пробелами до ширины поля.
    $fileText = $fileText.TrimEnd(' ')
    $productText = $productText.TrimEnd(' ')
  }
  if ($fileText -cne $manifest.version -or $productText -cne $manifest.version -or
      $info.FileVersionRaw.ToString() -cne $manifest.windowsVersion -or
      $info.ProductVersionRaw.ToString() -cne $manifest.windowsVersion) {
    throw "Версия $Path расходится с описью."
  }
}
Assert-ProductVersion "$clean/DayOnDisplay.exe" 'Day on Display'
Assert-ProductVersion "$packageDir/DayOnDisplay.exe" 'Day on Display Launcher'
$machine = @{ x64 = 0x8664; x86 = 0x014c; arm64 = 0xaa64 }[$Architecture]

function Assert-Image([string]$Path,[int]$Type,[string]$Hash) {
  if ((Get-FileHash -LiteralPath $Path).Hash -ine $Hash) { throw "Изменён файл $Path" }
  $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($Path))
  try {
    if ($reader.ReadUInt16() -ne 0x5a4d) { throw "Нет MZ в $Path" }
    $reader.BaseStream.Position = 0x3c
    $reader.BaseStream.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne $Type) { throw "Неверный PE $Path" }
  } finally { $reader.Dispose() }
}
Assert-Image $setup 0x14c $audit.setupSha256
Assert-ProductVersion $setup
if ($audit.launcherProtocol -ne 2 -or $audit.launcherSha256 -cne $audit.uninstallSha256 -or
    $audit.launcherBytes -ne $audit.uninstallBytes -or (Get-Item "$packageDir/Uninstall.exe").Length -ne $audit.uninstallBytes) { throw 'Несогласованные входы' }
Assert-Image "$packageDir/Uninstall.exe" $machine $audit.uninstallSha256
Assert-Image "$packageDir/DayOnDisplay.exe" $machine $audit.launcherSha256
if ((Get-Item "$packageDir/DayOnDisplay.exe").Length -ne $audit.launcherBytes) { throw 'Размер запускателя' }
$config = Import-PowerShellDataFile "$PSScriptRoot/cef.psd1"
Assert-Image "$clean/DayOnDisplay.CEF.exe" $machine $config.Targets[$Architecture].Bootstrap
if ($manifest.cef -ne $config.Version -or ($audit.files | Where-Object { $_.path -match '\.(exe|dll)$' -and $_.machine -ne $Architecture })) { throw 'Отчёт PE' }
if ($Installed) {
  $r = (Resolve-Path -LiteralPath $Installed).Path
  $record = Get-Content "$r/install.json" -Raw -Encoding UTF8 | ConvertFrom-Json
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if ($record.root -ine $r -or $record.sid -ne $sid -or $record.version -cne $manifest.version -or $record.channel -cne $manifest.channel -or
      $record.architecture -ne $Architecture -or $record.launcherBytes -ne $audit.launcherBytes -or
      $record.launcherSha256 -ine $audit.launcherSha256 -or $record.payloadSha256 -ine $audit.payloadSha256 -or
      (Get-FileHash "$r/payload.json").Hash -ine $audit.payloadSha256) { throw 'Подмена регистрации или описи' }
  if ($record.launcherProtocol -ne 2) { throw 'Старый протокол установки' }
  Assert-Image "$r/Uninstall.exe" $machine $audit.uninstallSha256
  Assert-Image "$r/DayOnDisplay.exe" $machine $audit.launcherSha256
  $installedFiles = @(& "$PSScriptRoot/package-inventory.ps1" -Package "$r/app" -Architecture $Architecture)
  if (Compare-Object $actual $installedFiles -Property path,size,sha256,machine -CaseSensitive) { throw 'Установленная копия изменилась' }
}
[pscustomobject]@{Setup=$setup; Architecture=$Architecture; Files=$actual.Count; Sha256=$audit.setupSha256; Installed=$Installed}
