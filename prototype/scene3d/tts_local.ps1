# PLACEHOLDER narration for the prototype only: Windows' built-in SAPI voice, one WAV
# per beat, so the renderer has real per-beat timing. Production keeps Google Chirp3 TTS.
param([string]$Manifest, [string]$OutDir)
Add-Type -AssemblyName System.Speech
$m = Get-Content $Manifest -Raw -Encoding UTF8 | ConvertFrom-Json
New-Item -ItemType Directory -Force $OutDir | Out-Null
$i = 0
foreach ($b in $m.beats) {
  $s = New-Object System.Speech.Synthesis.SpeechSynthesizer
  $s.SelectVoice("Microsoft David Desktop")
  $s.Rate = 2
  $s.SetOutputToWaveFile((Join-Path $OutDir ("beat_{0:D2}.wav" -f $i)))
  $s.Speak(($b.text -replace '\*\*', ''))
  $s.Dispose()
  $i++
}
