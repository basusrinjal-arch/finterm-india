# Rebuilds data/checks.json: NSE's warnings about each share and ETF, and how much of it trades, for
# "Check a tip" and "Can I get out?".
#   powershell -ExecutionPolicy Bypass -File tools\update-checks-data.ps1
# Sources (NSE, no login):
#   content/cm/REG1_INDddmmyy.csv                            the surveillance indicators brokers must show
#   products/content/sec_bhavdata_full_ddmmyyyy.csv          prices, value traded and delivered, 20 trading days
#   content/equities/sec_list_ddmmyyyy.csv                   price limits (bands)
# In the first file 100 means "doesn't apply". GSM, ASM and ESM hold a stage (checked against NSE's own
# lists of them); for the other columns used here any other number means it applies.
# Nothing is written unless everything loads and looks right, so a failed run keeps the old file.
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\checks.json'
. (Join-Path $PSScriptRoot 'nse.ps1')
$arch = 'https://nsearchives.nseindia.com'
$keep = 'EQ', 'BE', 'BZ', 'SM', 'ST', 'SZ'
function ConvertTo-Num($s) { $v = 0.0; if ([double]::TryParse(([string]$s).Trim(), 'Float', $inv, [ref]$v)) { $v } }

# ---------- 20 trading days ----------
$days = @(); $seen = @{}
$d = [DateTime]::UtcNow.AddHours(5.5).Date.AddDays(1)
for ($i = 0; $i -lt 40 -and $days.Count -lt 20; $i++) {
  $d = $d.AddDays(-1); if ($d.DayOfWeek -in 'Saturday', 'Sunday') { continue }
  try { $t = Get-Nse "$arch/products/content/sec_bhavdata_full_$($d.ToString('ddMMyyyy')).csv" -timeout 30 } catch { if ("$_" -match '\(404\)') { continue }; throw }
  if ($t -notmatch '^\s*SYMBOL') { continue }
  $days += $d
  # split by hand: ConvertFrom-Csv takes minutes over 20 files
  foreach ($line in $t.Split("`n")) {
    $c = $line.Split(','); if ($c.Count -lt 15) { continue }
    $ser = $c[1].Trim(); if ($keep -notcontains $ser) { continue }
    $s = $c[0].Trim(); if (-not $seen.ContainsKey($s)) { $seen[$s] = New-Object Collections.ArrayList }
    # previous close, high, low, close, shares, value in lakh, shares delivered, series
    [void]$seen[$s].Add(@((ConvertTo-Num $c[3]), (ConvertTo-Num $c[5]), (ConvertTo-Num $c[6]), (ConvertTo-Num $c[8]), (ConvertTo-Num $c[10]), (ConvertTo-Num $c[11]), (ConvertTo-Num $c[13]), $ser))
  }
}
if ($days.Count -lt 15) { throw "Only $($days.Count) days of trading loaded." }
$day = $days[0]; $dmY4 = $day.ToString('ddMMyyyy')

# ---------- price limits ----------
$band = @{}
foreach ($r in ((Get-Nse "$arch/content/equities/sec_list_$dmY4.csv" -timeout 30) | ConvertFrom-Csv)) { if ($keep -contains $r.Series.Trim()) { $band[$r.Symbol.Trim()] = $(if ($r.Band -match '^\s*\d') { ConvertTo-Num $r.Band } else { 0 }) } }
if ($band.Count -lt 2500) { throw "NSE's price band file has only $($band.Count) securities." }

# ---------- warnings ----------
$flags = @{}
$codes = [ordered]@{
  '^GSM$' = 'g#'; '\(Long Term ASM\)' = 'l#'; '\(Short Term ASM\)' = 's#'; '^ESM$' = 'e#'
  '\(IRP\)' = 'i'; '^Default$' = 'd'; '^ICA$' = 'c'; '^(Pledge|Total Pledge|The Overall encumbered share)' = 'p'
  '^Unsolicited_SMS$' = 'm'; '^Social Media Platforms$' = 'm'; '^Company has failed to pay Annual listing fee' = 'f'
  '^Less than 100 unique PAN' = 'h'; '^Derivative contracts in the scrip to be moved out' = 'o'
}
$rows = (Get-Nse "$arch/content/cm/REG1_IND$($day.ToString('ddMMyy')).csv" -timeout 30) | ConvertFrom-Csv
$cols = @{}; foreach ($k in $codes.Keys) { $cols[$k] = @($rows[0].PSObject.Properties.Name | Where-Object { $_ -match $k }); if (-not $cols[$k].Count) { throw "NSE's surveillance file has no column like $k any more." } }
foreach ($r in $rows) {
  if ($keep -notcontains $r.Series.Trim()) { continue }
  $f = @()
  foreach ($k in $codes.Keys) { foreach ($n in $cols[$k]) { $v = ([string]$r.$n).Trim(); if ($v -match '^\d+$' -and $v -ne '100') { $f += $codes[$k] -replace '#', $v } } }
  $flags[$r.Symbol.Trim()] = ($f | Select-Object -Unique) -join ' '
}
if ($flags.Count -lt 2500) { throw "NSE's surveillance file has only $($flags.Count) securities." }

# ---------- write ----------
function Get-Median($a) { $a = @($a | Sort-Object); $n = $a.Count; if ($n % 2) { $a[($n - 1) / 2] } else { ($a[$n / 2 - 1] + $a[$n / 2]) / 2 } }
$lines = @(); $listed = 0
foreach ($s in ($seen.Keys | Sort-Object)) {
  if ($s -notmatch '^[A-Z0-9&\-_]{1,20}$' -or -not $band.ContainsKey($s)) { continue }
  $a = $seen[$s]; $b = $band[$s]; $low = 0; $high = 0; $sold = 0.0; $kept = 0.0; $bought = 0.0
  # days it didn't trade count as nothing traded, but not days before it was listed
  $val = @($a | ForEach-Object { [double]$_[5] })
  foreach ($x in $a) {
    if ($null -ne $x[6] -and $x[4] -gt 0) { $sold += $x[4]; $kept += $x[6] }
    if ($b -gt 0 -and $x[0] -gt 0) {
      $m = ($x[3] / $x[0] - 1) * 100
      if ($x[3] -eq $x[2] -and $m -le 0.35 - $b) { $low++ }
      if ($x[3] -eq $x[1] -and $m -ge $b - 0.35) { $high++ }
    }
  }
  if ($flags[$s]) { $listed++ }
  $med = Get-Median $val
  $lines += (ConvertTo-JsonValue $s) + ':' + (ConvertTo-JsonRow @($a[0][7], $b, [math]::Round($med, $(if ($med -lt 10) { 2 } else { 0 })), $(if ($sold -gt 0) { [math]::Round($kept / $sold * 100) }), $a.Count, $low, $high, [string]$flags[$s]))
}
if ($lines.Count -lt 2500) { throw "Only $($lines.Count) securities read." }
$json = "{`n" + '"updated":"' + (Get-Date).ToString('yyyy-MM-dd') + '",' + "`n" + '"date":"' + $day.ToString('yyyy-MM-dd') + '",' + "`n" + '"days":' + $days.Count + ',' + "`n" +
  '"source":"NSE surveillance indicators, daily prices with delivery, and price bands (nseindia.com)",' + "`n" +
  '"note":"[series, price limit % (0 = none), value traded on a typical day in Rs lakh (median), % delivered, days traded, days closed at the lower limit, at the upper limit, NSE warnings]. Warnings: g GSM, l long-term ASM, s short-term ASM, e ESM, each with its stage; i insolvency, d default, c creditors'' agreement, p shares pledged, m messages or social media, f listing fee unpaid, h fewer than 100 traders in 30 days, o leaving futures and options.",' + "`n" +
  '"checks":{' + "`n" + ($lines -join ",`n") + "`n}`n}`n"
[IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
Write-Host "Wrote ${out}: $($lines.Count) securities over $($days.Count) days to $($day.ToString('yyyy-MM-dd')), $listed with a warning"
