# Rebuilds data/cpi.json: consumer prices in India month by month, for "What did I really earn?".
#   powershell -ExecutionPolicy Bypass -File tools\update-cpi-data.ps1
# Source: MoSPI, api.mospi.gov.in (CPI, all India, rural and urban together, no login). A new month
# comes out on about the 12th.
# MoSPI has a series with 2012 = 100, which ends in December 2025, and one with 2024 = 100. The old one
# is brought to the new scale by its own average for 2024, and used up to December 2024.
# Nothing is written unless every month is there, so a failed run keeps the old file.
$out = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\cpi.json'
. (Join-Path $PSScriptRoot 'nse.ps1')
$api = 'https://api.mospi.gov.in/api/cpi'
$months = 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'
function Get-Cpi($url) {
  $h = @{}
  $j = ConvertFrom-Json -InputObject (Get-Nse $url -timeout 40)
  foreach ($r in @($j.data)) {
    $m = [array]::IndexOf($months, [string]$r.month) + 1; $v = 0.0
    if ($m -gt 0 -and [double]::TryParse([string]$r.index, 'Float', $inv, [ref]$v) -and $v -gt 0) { $h['{0}-{1:00}' -f $r.year, $m] = $v }
  }
  $h
}

$index = @{}
$year = [DateTime]::UtcNow.AddHours(5.5).Year
if (Test-Path -LiteralPath $out) {
  # the old series is finished, so what was read before is kept
  foreach ($p in (ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($out))).index.PSObject.Properties) { if ($p.Name -lt '2025') { $index[$p.Name] = [double]$p.Value } }
}
if ($index.Count -lt 156) {
  $old = Get-Cpi "$api/getCPIIndex?base_year=2012&series=Back&year=2011,2012&sector_code=3&state_code=99&group_code=0&limit=40"
  foreach ($y in 2013..2024) { $h = Get-Cpi "$api/getCPIIndex?base_year=2012&series=Current&year=$y&sector_code=3&state_code=99&group_code=0&limit=20"; foreach ($k in $h.Keys) { $old[$k] = $h[$k] } }
  $avg = 0.0; foreach ($m in 1..12) { $v = $old['2024-{0:00}' -f $m]; if (-not $v) { throw "No CPI for 2024-$m." }; $avg += $v / 12 }
  foreach ($k in $old.Keys) { $index[$k] = [math]::Round($old[$k] / $avg * 100, 2) }
}
$new = Get-Cpi "$api/getCPIData?base_year=2024&year=$((2025..$year) -join ',')&state_code=1&sector_code=3&division_code=0&limit=$(12 * ($year - 2023))"
foreach ($k in $new.Keys) { if ($k -ge '2025') { $index[$k] = $new[$k] } }

$keys = @($index.Keys | Sort-Object); $last = $keys[-1]
for ($d = [datetime]"$($keys[0])-01"; $d.ToString('yyyy-MM') -le $last; $d = $d.AddMonths(1)) { if (-not $index[$d.ToString('yyyy-MM')]) { throw "CPI for $($d.ToString('yyyy-MM')) is missing." } }
if ($last -lt [DateTime]::UtcNow.AddMonths(-4).ToString('yyyy-MM')) { throw "The newest CPI is for $last." }
$json = "{`n" + '"updated":"' + (Get-Date).ToString('yyyy-MM-dd') + '",' + "`n" + '"last":"' + $last + '",' + "`n" + '"source":"CPI, all India combined, MoSPI (mospi.gov.in)",' + "`n" +
  '"note":"2024 = 100. Up to December 2024 from the 2012 = 100 series, brought to this scale by its average for 2024.",' + "`n" +
  '"index":{' + (($keys | ForEach-Object { '"' + $_ + '":' + $index[$_].ToString('R', $inv) }) -join ',') + "}`n}`n"
# "updated" alone isn't news
if ((Test-Path -LiteralPath $out) -and ([IO.File]::ReadAllText($out) -replace '\r', '' -replace '"updated":"[^"]*"', '') -eq ($json -replace '"updated":"[^"]*"', '')) { Write-Host "CPI: still $last"; return }
[IO.File]::WriteAllText($out, $json, (New-Object Text.UTF8Encoding $false))
Write-Host "Wrote ${out}: $($keys.Count) months to $last, $($index[$last])"
