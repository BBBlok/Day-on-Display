param(
  [Parameter(Mandatory = $true)][string]$ResourceCompiler,
  [Parameter(Mandatory = $true)][string]$ResourceConverter,
  [string]$OutputDirectory = $PSScriptRoot,
  [ValidateSet('386','amd64','arm64')][string]$GoArch,
  [switch]$Launcher
)

$ErrorActionPreference = 'Stop'
$resourceCompiler = (Resolve-Path -LiteralPath $ResourceCompiler).Path
$resourceConverter = (Resolve-Path -LiteralPath $ResourceConverter).Path
$resource = [IO.Path]::GetTempFileName()
$object = [IO.Path]::GetTempFileName()
Push-Location -LiteralPath $PSScriptRoot
try {
  $options = @()
  if ($GoArch) {
    if ($OutputDirectory -eq $PSScriptRoot) { throw 'Ресурс выпуска требует отдельного временного каталога.' }
    $options = @('/d', 'PACKAGED_VERSION', '/i', $OutputDirectory)
    if ($Launcher) { $options += '/d','DOD_LAUNCHER' }
    # ICO с одной PNG-записью. Встроенный значок и значок окна берём из одного файла.
    $png = [IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'controls/icon.png'))
    if ([BitConverter]::ToString($png,16,10) -ne '00-00-00-20-00-00-00-20-08-06') {
      throw 'Ожидался значок PNG 32×32 RGBA.'
    }
    $ico = [byte[]]@(0,0,1,0,1,0,32,32,0,0,1,0,32,0)
    $ico += [BitConverter]::GetBytes([int]$png.Length)
    $ico += [BitConverter]::GetBytes([int]22)
    [IO.File]::WriteAllBytes((Join-Path $OutputDirectory 'day-on-display.ico'), [byte[]]($ico + $png))
  }
  & $resourceCompiler /nologo @options /fo $resource desktop_manifest.rc
  if ($LASTEXITCODE -ne 0) { throw 'Не удалось скомпилировать манифест приложения.' }
  $targets = [ordered]@{ X86 = '386'; X64 = 'amd64'; ARM64 = 'arm64' }
  foreach ($machine in $targets.Keys) {
    if ($GoArch -and $targets[$machine] -ne $GoArch) { continue }
    & $resourceConverter /NOLOGO "/MACHINE:$machine" "/OUT:$object" $resource
    if ($LASTEXITCODE -ne 0) { throw "Не удалось подготовить COFF-ресурс для $machine." }
    $bytes = [IO.File]::ReadAllBytes($object)
    # Отладочная секция cvtres содержит абсолютный путь к временному файлу.
    if ([Text.Encoding]::ASCII.GetString($bytes, 20, 8) -ne '.debug$S') {
      throw 'Неизвестное расположение отладочной секции cvtres.'
    }
    $debugSize = [BitConverter]::ToInt32($bytes, 36)
    $debugStart = [BitConverter]::ToInt32($bytes, 40)
    $end = $debugStart + $debugSize
    [Array]::Copy($bytes, $end, $bytes, $debugStart, $bytes.Length - $end)
    [Array]::Resize([ref]$bytes, ($bytes.Length - $debugSize))
    [Array]::Clear($bytes, 36, 8)
    $sectionCount = [BitConverter]::ToUInt16($bytes, 2)
    for ($section = 1; $section -lt $sectionCount; $section++) {
      foreach ($field in 20, 24, 28) {
        $offset = 20 + $section * 40 + $field
        $pointer = [BitConverter]::ToInt32($bytes, $offset)
        if ($pointer -ge $end) {
          [BitConverter]::GetBytes([int]($pointer - $debugSize)).CopyTo($bytes, $offset)
        }
      }
    }
    [Array]::Clear($bytes, 4, 4) # Не сохраняем время создания COFF.
    $symbolTable = [BitConverter]::ToInt32($bytes, 8) - $debugSize
    [BitConverter]::GetBytes([int]$symbolTable).CopyTo($bytes, 8)
    if ([Text.Encoding]::ASCII.GetString($bytes, $symbolTable, 8) -ne '@comp.id' -or
        [Text.Encoding]::ASCII.GetString($bytes, $symbolTable + 36, 8) -ne '.debug$S') {
      throw 'Неизвестный формат служебных символов cvtres.'
    }
    [Array]::Clear($bytes, $symbolTable + 54, 4)
    # Go пропускает отладочные символы и не принимает абсолютный @comp.id от cvtres.
    $bytes[$symbolTable + 12] = 0xfe
    $bytes[$symbolTable + 13] = 0xff
    $path = Join-Path $OutputDirectory ("desktop_manifest_windows_{0}.syso" -f $targets[$machine])
    [IO.File]::WriteAllBytes($path, $bytes)
  }
} finally {
  Pop-Location
  Remove-Item -LiteralPath $resource, $object -ErrorAction SilentlyContinue
}
