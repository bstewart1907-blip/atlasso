@echo off
REM Starts a tiny local web server for the game and opens it in your browser.
REM Close this black window to stop the game server.
cd /d "%~dp0"
start "" http://localhost:8765
python -m http.server 8765 --bind 127.0.0.1
