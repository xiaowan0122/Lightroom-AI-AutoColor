param([switch]$Check)

$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$node = (Get-Command node.exe -ErrorAction Stop).Source
$entry = Join-Path $PSScriptRoot 'start_gui.mjs'
$info = [System.Diagnostics.ProcessStartInfo]::new()
$info.FileName = $node
$info.Arguments = '"' + $entry + '"'
$info.WorkingDirectory = $root
$info.UseShellExecute = $false
$info.RedirectStandardOutput = $true
$info.CreateNoWindow = $true
$process = [System.Diagnostics.Process]::Start($info)
$line = $process.StandardOutput.ReadLineAsync()
if (!$line.Wait(12000) -or $line.Result -notmatch '^http://127\.0\.0\.1:\d+$') {
    throw 'Lightroom AI 启动失败，请运行 node scripts/start_gui.mjs 查看启动错误。'
}
if ($Check) {
    try {
        $response = Invoke-WebRequest -Uri $line.Result -UseBasicParsing -TimeoutSec 5
        if ($response.StatusCode -ne 200) { throw 'Local GUI HTTP startup check failed.' }
        Write-Output "GUI HTTP startup: $($response.StatusCode)"
    } finally {
        $process.Kill()
        $process.WaitForExit()
    }
    exit 0
}
Start-Process $line.Result
Write-Host 'Lightroom AI 已启动。请保留此窗口，任务完成后关闭。'
$process.WaitForExit()
exit $process.ExitCode
