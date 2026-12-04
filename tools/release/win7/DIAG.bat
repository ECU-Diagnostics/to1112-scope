@echo off
chcp 866 >nul
cd /d "%~dp0"
set "OUT=%~dp0diag.txt"
set "KEY=HKLM\SYSTEM\CurrentControlSet\Enum\USB\VID_101F&PID_101E"
echo Собираю сведения...
> "%OUT%" echo === TO1112 diag
>> "%OUT%" ver
>> "%OUT%" echo arch=%PROCESSOR_ARCHITECTURE% wow=%PROCESSOR_ARCHITEW6432%
>> "%OUT%" echo root=%~dp0
>> "%OUT%" echo === os
>> "%OUT%" wmic os get Caption,CSDVersion,OSArchitecture /value 2>&1
>> "%OUT%" echo === usb
>> "%OUT%" reg query "%KEY%" /s 2>&1
>> "%OUT%" reg query "%KEY%&MI_00" /s 2>&1
>> "%OUT%" echo === processes
>> "%OUT%" tasklist /nh /fi "imagename eq scoped.exe" 2>&1
>> "%OUT%" tasklist /nh /fi "imagename eq firefox.exe" 2>&1
>> "%OUT%" echo === port
netstat -an | find "8090" >> "%OUT%" 2>&1
>> "%OUT%" echo === server log
if exist server\scoped.log >> "%OUT%" type server\scoped.log
echo Готово: файл diag.txt. Пришлите его.
start "" notepad "%OUT%"
pause
