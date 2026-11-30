@echo off
setlocal
set "REPLAYMOD_REBUILD_NATIVE=1"
call "%~dp0Start-Windows.cmd" %*
exit /b %errorlevel%
