# Rebuilds data/options.json: expiry dates, lot sizes and closing prices of NIFTY and BANKNIFTY
# options, for the Options tab.
#   powershell -ExecutionPolicy Bypass -File tools\update-options-data.ps1
# Source (NSE, no login): the F&O bhavcopy of the latest trading day that has been published,
#   nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_yyyymmdd_F_0000.csv.zip
# Kept: expiries in the next 100 days, strikes within 10% of the index. A price is null if that
# option did not trade that day (NSE then gives a worked-out price, not a real one).
# Nothing is written unless it all looks right, so a failed run keeps the old file.
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\options.json'
. (Join-Path $PSScriptRoot 'nse.ps1')
Add-Type -AssemblyName System.IO.Compression.FileSystem
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('nse-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $day = $null
  for ($i = 0; $i -lt 12 -and -not $day; $i++) {
    $d = [DateTime]::UtcNow.AddHours(5.5).Date.AddDays(-$i)
    if ($d.DayOfWeek -in 'Saturday', 'Sunday') { continue }
    $name = 'BhavCopy_NSE_FO_0_0_0_{0}_F_0000.csv' -f $d.ToString('yyyyMMdd')
    try { Get-Nse "https://nsearchives.nseindia.com/content/fo/$name.zip" -outFile "$tmp\fo.zip" -timeout 40; $day = $d } catch { if ("$_" -notmatch '\(404\)') { throw } }
  }
  if (-not $day) { throw 'No NSE F&O file in the last 12 days.' }
  $zip = [IO.Compression.ZipFile]::OpenRead("$tmp\fo.zip")
  try {
    $e = $zip.Entries | Where-Object { $_.FullName -eq $name }
    if (-not $e) { throw "$name is missing from the NSE zip." }
    [IO.Compression.ZipFileExtensions]::ExtractToFile($e, "$tmp\fo.csv")
  } finally { $zip.Dispose() }

  # the file has every stock's options too: keep the two indices before parsing it
  $lines = [IO.File]::ReadAllLines("$tmp\fo.csv")
  $keep = @($lines[0]) + @($lines | Where-Object { $_.Contains(',IDO,') -and ($_.Contains(',NIFTY,') -or $_.Contains(',BANKNIFTY,')) })
  $rows = $keep | ConvertFrom-Csv
  $last = $day.AddDays(100).ToString('yyyy-MM-dd'); $first = $day.ToString('yyyy-MM-dd')
  $parts = foreach ($sym in 'NIFTY', 'BANKNIFTY') {
    $mine = @($rows | Where-Object { $_.TckrSymb -eq $sym -and $_.FinInstrmTp -eq 'IDO' })
    if ($mine.Count -lt 200) { throw "Only $($mine.Count) $sym options in the file." }
    $spot = [double]::Parse($mine[0].UndrlygPric, $inv); $lots = @($mine | ForEach-Object { $_.NewBrdLotQty } | Sort-Object -Unique)
    if (-not ($spot -gt 0) -or $lots.Count -ne 1) { throw "${sym}: spot $spot, lot sizes $($lots -join ', ')" }
    $exp = @{}
    foreach ($r in $mine) {
      $x = $r.FininstrmActlXpryDt; $k = [double]::Parse($r.StrkPric, $inv)
      if ($x -le $first -or $x -gt $last -or [math]::Abs($k / $spot - 1) -gt 0.1 -or [double]$r.TtlTradgVol -le 0) { continue }
      if (-not $exp.ContainsKey($x)) { $exp[$x] = @{} }
      if (-not $exp[$x].ContainsKey($k)) { $exp[$x][$k] = @($k, $null, $null) }
      $exp[$x][$k][$(if ($r.OptnTp -eq 'CE') { 1 } else { 2 })] = [double]::Parse($r.ClsPric, $inv)
    }
    if ($exp.Count -lt 2) { throw "${sym}: only $($exp.Count) expiries." }
    $body = foreach ($x in ($exp.Keys | Sort-Object)) { '"' + $x + '":[' + (($exp[$x].Keys | Sort-Object | ForEach-Object { ConvertTo-JsonRow $exp[$x][$_] }) -join ',') + ']' }
    '"' + $sym + '":{"lot":' + $lots[0] + ',"spot":' + $spot.ToString('R', $inv) + ',"expiries":{' + "`n" + ($body -join ",`n") + "`n}}"
    Write-Host "${sym}: lot $($lots[0]), spot $spot, $($exp.Count) expiries, $(($exp.Values | ForEach-Object { $_.Count } | Measure-Object -Sum).Sum) strikes"
  }
  $json = "{`n" + (@(
    ('"updated":"' + (Get-Date).ToString('yyyy-MM-dd') + '"')
    ('"date":"' + $first + '"')
    '"source":"NSE F&O bhavcopy (nsearchives.nseindia.com)"'
    '"note":"expiries: date -> [strike, call close, put close]; null = did not trade that day."'
  ) + $parts -join ",`n") + "`n}`n"
  [IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
  Write-Host "Wrote $out for the $first close"
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force }
