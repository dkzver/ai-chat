@echo off
cd /d "%~dp0"

powershell -NoProfile -ExecutionPolicy Bypass -Command "$root = $PWD.Path; $pidFile = Join-Path $root 'server.pid'; if (Test-Path $pidFile) { $old = (Get-Content $pidFile | Select-Object -First 1).Trim(); if ($old -match '^\d+$' -and (Get-Process -Id $old -ErrorAction SilentlyContinue)) { Write-Host ('Server is already running (PID ' + $old + ').'); exit 0 }; Remove-Item $pidFile -Force -ErrorAction SilentlyContinue }; $nodeArgs = @(); if (Test-Path (Join-Path $root '.env')) { $nodeArgs += '--env-file=.env' }; $nodeArgs += 'server.js'; $p = Start-Process -FilePath 'node' -ArgumentList $nodeArgs -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $root 'server.log') -RedirectStandardError (Join-Path $root 'server.err.log'); Start-Sleep -Milliseconds 1500; if ($p.HasExited) { Write-Host 'Server failed to start. Error log:'; Get-Content (Join-Path $root 'server.err.log') -Tail 20; exit 1 }; Set-Content -Path $pidFile -Value $p.Id -NoNewline; Write-Host ('Server started: http://localhost:3002 (PID ' + $p.Id + ')'); Write-Host 'Logs: server.log'"

if errorlevel 1 pause
