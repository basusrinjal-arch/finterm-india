# Shared by update-market-data.ps1 and update-stock-data.ps1: downloads from NSE.
#   . (Join-Path $PSScriptRoot 'nse.ps1')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
$ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36'
$inv = [Globalization.CultureInfo]::InvariantCulture
$session = $null
# NSE sometimes leaves a request hanging, and its API only answers a session that has already
# opened a page. So: short timeouts, and up to four tries, each with a fresh session.
function Get-Nse($url, [switch]$api, $outFile, $timeout = 10) {
  for ($try = 1; ; $try++) {
    try {
      $opt = @{ Uri = $url; UserAgent = $ua; UseBasicParsing = $true; TimeoutSec = $timeout }
      if ($api) {
        if (-not $script:session) {
          $s = New-Object Microsoft.PowerShell.Commands.WebRequestSession
          Invoke-WebRequest 'https://www.nseindia.com/companies-listing/corporate-filings-event-calendar' -UserAgent $ua -WebSession $s -UseBasicParsing -TimeoutSec 10 | Out-Null
          $script:session = $s
        }
        $opt.WebSession = $script:session
        $opt.Headers = @{ Accept = 'application/json'; Referer = 'https://www.nseindia.com/' }
      }
      if ($outFile) { Invoke-WebRequest @opt -OutFile $outFile; return }
      return (Invoke-WebRequest @opt).Content
    } catch {
      # the file isn't there (a holiday, or not published yet): trying again won't help
      if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -eq 404) { throw "$url was not found (404)" }
      $script:session = $null
      if ($try -ge 4) { throw "$url failed $try times: $($_.Exception.Message)" }
      Write-Host "Try $try failed ($($_.Exception.Message)); retrying."
      Start-Sleep -Seconds (2 * $try)
    }
  }
}
function Get-NseJson($path, $timeout = 10) {
  # -InputObject, and no pipeline: PowerShell 5.1 passes a JSON array on as one object
  , (ConvertFrom-Json -InputObject (Get-Nse "https://www.nseindia.com/api/$path" -api -timeout $timeout))
}
function ConvertTo-IsoDate($s) { [datetime]::ParseExact(([string]$s).Trim(), 'dd-MMM-yyyy', $inv).ToString('yyyy-MM-dd') }
function ConvertTo-JsonValue($v) { if ($null -eq $v) { 'null' } elseif ($v -is [string]) { ConvertTo-Json $v -Compress } else { ([double]$v).ToString('R', $inv) } }
function ConvertTo-JsonRow($r) { '[' + (($r | ForEach-Object { ConvertTo-JsonValue $_ }) -join ',') + ']' }
