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
!macroend

; 取消安装或中途失败时 customInstall 不会执行；这里兜底抹掉 %TEMP% 里的
; 令牌备份（正常路径下备份已被 customInstall 删除，这里是 no-op）。
Function .onGUIEnd
  RMDir /r "$TEMP\IMI-LAN-config-backup"
FunctionEnd
