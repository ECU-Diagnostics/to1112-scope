@echo off
chcp 866 >nul
title TO1112
cd /d "%~dp0"
set "ROOT=%~dp0"

set "ARCH=32"
if /i "%PROCESSOR_ARCHITECTURE%"=="AMD64" set "ARCH=64"
if /i "%PROCESSOR_ARCHITEW6432%"=="AMD64" set "ARCH=64"
set "SRV=%ROOT%bin%ARCH%\scoped.exe"
set "FF=%ROOT%firefox%ARCH%\firefox.exe"
set "LOG=%ROOT%server\scoped.log"
set "STOP=%ROOT%server\stop.flag"
set "KEY=HKLM\SYSTEM\CurrentControlSet\Enum\USB\VID_101F&PID_101E"

tasklist /nh /fi "imagename eq scoped.exe" | find /i "scoped.exe" >nul
if errorlevel 1 goto driver
echo Сервер уже запущен. Если осциллограф открыт, просто закройте это окно.
echo Иначе нажмите любую клавишу, и сервер перезапустится.
pause >nul
taskkill /f /im scoped.exe >nul 2>&1

:driver
call :has_driver
if not errorlevel 1 goto run
reg query "%KEY%" >nul 2>&1
if not errorlevel 1 goto zadig

echo Подключите осциллограф к компьютеру USB-кабелем и включите его.
echo Жду до двух минут...
set /a N=0
:plug
ping -n 3 127.0.0.1 >nul
reg query "%KEY%" >nul 2>&1
if not errorlevel 1 goto plugged
set /a N+=1
if %N% geq 40 goto noplug
goto plug
:plugged
ping -n 6 127.0.0.1 >nul
call :has_driver
if not errorlevel 1 goto run
goto zadig
:noplug
echo Прибор не найден. Запускаю без него, он подключится, когда появится драйвер.
goto run

:zadig
echo.
echo ПЕРВЫЙ ЗАПУСК: нужно один раз поставить драйвер USB.
echo Сейчас откроется окно Zadig, Windows спросит разрешение.
echo   1. Проверьте, что в строке USB ID стоит 101F 101E.
echo   2. Справа от стрелки должно быть WinUSB.
echo   3. Нажмите большую кнопку Install Driver и дождитесь конца.
echo.
pause
reg add "HKCU\Software\Akeo Consulting\Zadig" /v UpdateCheckInterval /t REG_DWORD /d 4294967295 /f >nul 2>&1
start "" /d "%ROOT%driver" /wait "%ROOT%driver\zadig-2.9.exe"
call :has_driver
if not errorlevel 1 goto run
echo Драйвер не найден. Если в браузере прибор не подключится, запустите DIAG.bat.

:run
del "%STOP%" >nul 2>&1
start "" /b "%SRV%" --host 127.0.0.1 --port 8090 --cali "%ROOT%server\root_cali.dat" --no-mirror --stop-file "%STOP%" > "%LOG%" 2>&1

set /a N=0
:wait
netstat -an | find "127.0.0.1:8090" | find "0.0.0.0:0" >nul
if not errorlevel 1 goto browser
ping -n 2 127.0.0.1 >nul
tasklist /nh /fi "imagename eq scoped.exe" | find /i "scoped.exe" >nul
if errorlevel 1 goto noserver
set /a N+=1
if %N% geq 8 goto browser
goto wait

:noserver
echo Сервер не запустился:
type "%LOG%"
echo.
echo Запустите DIAG.bat и пришлите файл diag.txt.
pause
exit /b 1

:browser
echo Осциллограф открывается в браузере.
echo Это окно не закрывайте. Закончили работу: закройте окно браузера.
start "" /wait "%FF%" --no-remote --wait-for-browser --profile "%ROOT%profile" http://127.0.0.1:8090/

:ffwait
ping -n 3 127.0.0.1 >nul
tasklist /nh /fi "imagename eq firefox.exe" | find /i "firefox.exe" >nul
if not errorlevel 1 goto ffwait

echo.> "%STOP%"
set /a N=0
:stopwait
tasklist /nh /fi "imagename eq scoped.exe" | find /i "scoped.exe" >nul
if errorlevel 1 goto done
set /a N+=1
if %N% geq 8 goto kill
ping -n 2 127.0.0.1 >nul
goto stopwait
:kill
taskkill /f /im scoped.exe >nul 2>&1
:done
del "%STOP%" >nul 2>&1
exit /b 0

:has_driver
reg query "%KEY%" /s 2>nul | find /i "WinUSB" >nul
if not errorlevel 1 exit /b 0
reg query "%KEY%&MI_00" /s 2>nul | find /i "WinUSB" >nul
exit /b %errorlevel%
