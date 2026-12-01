$ErrorActionPreference = 'Stop'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path $csc)) {
  throw "csc.exe tidak ditemukan di $csc"
}
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $dist | Out-Null

$outExe = Join-Path $dist 'AthhjQrisListener.exe'
& $csc /nologo /optimize+ /target:exe /reference:System.Web.Extensions.dll "/out:$outExe" (Join-Path $root 'Program.cs')
if ($LASTEXITCODE -ne 0) {
  throw "Kompilasi gagal dengan kode $LASTEXITCODE"
}
Copy-Item -Force (Join-Path $root 'config.example.json') (Join-Path $dist 'config.example.json')
Write-Host "Build sukses: $outExe"
& $outExe --self-test
