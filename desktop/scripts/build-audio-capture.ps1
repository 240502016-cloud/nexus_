# Nexus ses yakalama yardımcısını Windows'ta hazır gelen .NET Framework derleyicisiyle derler.
# Ek SDK veya indirme gerektirmez; çıktı native/NexusAudioCapture.exe olur.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { throw ".NET Framework 4 derleyicisi bulunamadı: $csc" }
$source = Join-Path $root "native\NexusAudioCapture.cs"
$output = Join-Path $root "native\NexusAudioCapture.exe"
& $csc /nologo /optimize+ /platform:x64 /target:exe "/out:$output" $source
if ($LASTEXITCODE -ne 0) { throw "NexusAudioCapture derlenemedi." }
Write-Output "Built $output"
