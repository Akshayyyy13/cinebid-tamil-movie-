@echo off
cd /d "%~dp0"
echo Starting CineBid Movie Auction Server...
start "" http://localhost:3456
node server.js
pause
