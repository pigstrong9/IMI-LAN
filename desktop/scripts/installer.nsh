!macro preInit
  ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${if} $R0 == ""
    ReadRegStr $R0 HKCU "${INSTALL_REGISTRY_KEY}" "InstallDir"
  ${endif}
  ${if} $R0 == ""
    StrCpy $R0 "$LOCALAPPDATA\Programs\IMI-LAN"
  ${endif}
  ; 旧配置（含登录令牌）先备份到临时目录，customInstall 恢复后立即删除；
  ; 安装被取消/中途失败时由下方 .onGUIEnd 兜底清理，避免令牌留在 %TEMP%。
  ${If} ${FileExists} "$R0\go2rtc.yaml"
    CreateDirectory "$TEMP\IMI-LAN-config-backup"
    CopyFiles /SILENT "$R0\go2rtc.yaml" "$TEMP\IMI-LAN-config-backup\go2rtc.yaml"
  ${EndIf}
!macroend

!macro customInstall
  ${if} ${FileExists} "$TEMP\IMI-LAN-config-backup\go2rtc.yaml"
    CopyFiles /SILENT "$TEMP\IMI-LAN-config-backup\go2rtc.yaml" "$INSTDIR\go2rtc.yaml"
  ${endif}
  ; 备份里是登录令牌，恢复完必须从临时目录抹掉
  RMDir /r "$TEMP\IMI-LAN-config-backup"

  ; 防火墙：go2rtc 用 0.0.0.0 的临时 UDP 端口收摄像头回包，首次监听时
  ; Windows 会弹带「专用网络 / 公用网络」勾选框的安全警报。用户少勾一个、
  ; 或点「取消」（Windows 会自动写阻止规则，阻止优先于允许）就会一直连不上。
  ; 这里在引擎启动前用提权副本写死 profile=any 的规则，不再依赖用户勾选。
  ; 让 netsh 自己做 name+program 过滤：输出字段是本地化的、中文路径还有
  ; GBK / UTF-8 编码差异，解析文本不可靠；规则完全匹配时退出码为 0。
  nsExec::ExecToStack 'netsh advfirewall firewall show rule name="IMI-LAN-engine" program="$INSTDIR\go2rtc.exe" dir=in action=allow enable=yes'
  Pop $R0
  Pop $R1
  ${If} $R0 != "0"
    ; 规则缺失 / 指向旧安装目录才提权；覆盖安装不会重复弹 UAC。
    ; 取消 UAC 不影响安装：应用启动时会兜底提示，托盘也能随时重试。
    ExecShell "runas" "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "--fix-firewall" SW_HIDE
  ${EndIf}
!macroend

; 取消安装或中途失败时 customInstall 不会执行；这里兜底抹掉 %TEMP% 里的
; 令牌备份（正常路径下备份已被 customInstall 删除，这里是 no-op）。
Function .onGUIEnd
  RMDir /r "$TEMP\IMI-LAN-config-backup"
FunctionEnd
