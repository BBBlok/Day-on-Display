$ErrorActionPreference = 'Stop'
$dir = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../work/installer-00a'))
if (Test-Path -LiteralPath "$dir/compiler") { throw 'Каталог компилятора уже существует.' }
New-Item -Path $dir -ItemType Directory -Force | Out-Null
$exe = "$dir/innosetup-7.1.1-x64.exe"
Invoke-WebRequest -UseBasicParsing -Uri 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe' -OutFile $exe
if ((Get-FileHash -LiteralPath $exe).Hash -ne '8A5A6711C3766A6E5FB74F280BA0E3551E719CE94538D901FDBD1F8F9920B3F0') {
  throw 'Неверная контрольная сумма дистрибутива Inno Setup.'
}
$signature = Get-AuthenticodeSignature -LiteralPath $exe
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.GetNameInfo('SimpleName',$false) -cne 'Pyrsys B.V.') {
  throw 'Подпись издателя Inno Setup не подтверждена.'
}
$p = Start-Process -WindowStyle Hidden -Wait -PassThru -FilePath $exe -ArgumentList ('/PORTABLE=1 /CURRENTUSER /NOICONS /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR="' + $dir + '\compiler"')
if ($p.ExitCode -ne 0) { throw 'Не удалось распаковать Inno Setup.' }
