@echo off
chcp 65001 >nul
echo Starting Think Like Author Zotero Bridge on http://127.0.0.1:17420 ...
node "%~dp0bridge\server.mjs"
pause
