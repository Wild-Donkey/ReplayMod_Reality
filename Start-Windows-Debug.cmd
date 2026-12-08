@echo off
setlocal
set "REPLAYMOD_PERFORMANCE_DEBUG=1"
call "%~dp0Start-Windows.cmd" %*
exit /b %errorlevel%
